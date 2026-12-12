import type { BatchJobState } from './types';

/**
 * FIFO AsyncMutex preventing concurrent race conditions on shared mutable state
 * (result ledgers, token accumulators, and disk export writers).
 */
export class AsyncMutex {
  private locked = false;
  private queue: Array<() => void> = [];
  public acquisitions = 0;

  async acquire(): Promise<() => void> {
    this.acquisitions++;
    if (!this.locked) {
      this.locked = true;
      return this.createRelease();
    }
    return new Promise<() => void>((resolve) => {
      this.queue.push(() => {
        resolve(this.createRelease());
      });
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.locked = false;
      }
    };
  }

  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/**
 * Per-key lock ensuring two concurrent requests for the same case_id never overlap,
 * preventing duplicate API billing or out-of-order overwrites.
 */
export class PerKeyLock {
  private locks = new Map<string, AsyncMutex>();

  async runForKey<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    let mutex = this.locks.get(key);
    if (!mutex) {
      mutex = new AsyncMutex();
      this.locks.set(key, mutex);
    }
    return mutex.runExclusive(fn);
  }

  get activeKeyCount(): number {
    return this.locks.size;
  }
}

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  isRetryable?: (err: unknown) => boolean;
  onRetry?: (attempt: number, delayMs: number, err: unknown) => void;
  signal?: AbortSignal;
}

export function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|500|502|503|504|rate limit|quota|timeout|ECONNRESET|ETIMEDOUT|fetch failed|overloaded/i.test(
    msg
  );
}

export async function withExponentialBackoff<T>(
  fn: () => Promise<T>,
  options: RetryOptions
): Promise<T> {
  let attempt = 0;
  while (true) {
    if (options.signal?.aborted) {
      throw new Error('Operation cancelled');
    }
    try {
      return await fn();
    } catch (err) {
      const retryable = options.isRetryable ? options.isRetryable(err) : isTransientError(err);
      if (!retryable || attempt >= options.maxRetries || options.signal?.aborted) {
        throw err;
      }
      attempt++;
      const jitter = Math.floor(Math.random() * 120);
      const delay = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1) + jitter);
      options.onRetry?.(attempt, delay, err);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        options.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('Operation cancelled'));
          },
          { once: true }
        );
      });
    }
  }
}

export interface ConcurrentRunOptions<TItem, TResult> {
  jobId: string;
  datasetSplit: 'sample' | 'scored';
  mode: 'gemini_agent' | 'gemini_hybrid';
  items: TItem[];
  getKey: (item: TItem) => string;
  worker: (item: TItem, signal: AbortSignal) => Promise<TResult>;
  concurrency: number;
  maxRetries?: number;
  baseDelayMs?: number;
  onResult?: (key: string, result: TResult) => Promise<void> | void;
  onStateChange?: (state: BatchJobState) => void;
  signal?: AbortSignal;
}

export interface ConcurrentRunOutput<TResult> {
  state: BatchJobState;
  results: Map<string, TResult>;
  errors: Map<string, string>;
}

/**
 * Race-condition-free bounded-concurrency worker pool with:
 * - Deterministic input deduplication
 * - Per-key mutual exclusion
 * - Shared ledger AsyncMutex for atomic result/metrics updates
 * - Exponential backoff retries
 * - Graceful AbortSignal cancellation
 */
export async function runConcurrentBatch<TItem, TResult>(
  options: ConcurrentRunOptions<TItem, TResult>
): Promise<ConcurrentRunOutput<TResult>> {
  const concurrency = Math.max(1, Math.min(12, Math.floor(options.concurrency)));
  const stateMutex = new AsyncMutex();
  const keyLock = new PerKeyLock();

  // Deduplicate incoming case IDs while preserving original order
  const seenKeys = new Set<string>();
  const uniqueItems: TItem[] = [];
  let dedupSkips = 0;
  for (const item of options.items) {
    const key = options.getKey(item);
    if (seenKeys.has(key)) {
      dedupSkips++;
      continue;
    }
    seenKeys.add(key);
    uniqueItems.push(item);
  }

  const results = new Map<string, TResult>();
  const errors = new Map<string, string>();
  const startedMs = Date.now();

  const state: BatchJobState = {
    job_id: options.jobId,
    status: 'running',
    dataset_split: options.datasetSplit,
    mode: options.mode,
    concurrency,
    total_cases: uniqueItems.length,
    completed_cases: 0,
    failed_cases: 0,
    active_workers: 0,
    peak_concurrency: 0,
    lock_acquisitions: 0,
    retries: 0,
    dedup_skips: dedupSkips,
    started_at: new Date(startedMs).toISOString(),
    finished_at: null,
    elapsed_ms: 0,
    active_case_ids: [],
    recent_logs: [],
  };

  const pushLog = (caseId: string, level: 'info' | 'warn' | 'error', message: string) => {
    state.recent_logs.unshift({
      timestamp: new Date().toISOString(),
      case_id: caseId,
      level,
      message,
    });
    if (state.recent_logs.length > 60) {
      state.recent_logs.length = 60;
    }
  };

  const emitState = () => {
    state.elapsed_ms = Date.now() - startedMs;
    state.lock_acquisitions = stateMutex.acquisitions;
    options.onStateChange?.({
      ...state,
      active_case_ids: [...state.active_case_ids],
      recent_logs: [...state.recent_logs],
    });
  };

  emitState();

  let cursor = 0;

  const workerLoop = async () => {
    while (true) {
      if (options.signal?.aborted) break;

      // Atomically claim the next item index under stateMutex
      let nextItem: TItem | undefined;
      let nextKey = '';
      await stateMutex.runExclusive(() => {
        if (cursor < uniqueItems.length) {
          nextItem = uniqueItems[cursor++];
          nextKey = options.getKey(nextItem);
          state.active_workers++;
          state.peak_concurrency = Math.max(state.peak_concurrency, state.active_workers);
          state.active_case_ids.push(nextKey);
          emitState();
        }
      });

      if (!nextItem) break;

      try {
        const res = await keyLock.runForKey(nextKey, () =>
          withExponentialBackoff(
            () => options.worker(nextItem!, options.signal ?? new AbortController().signal),
            {
              maxRetries: options.maxRetries ?? 2,
              baseDelayMs: options.baseDelayMs ?? 350,
              maxDelayMs: 4000,
              signal: options.signal,
              onRetry: (attempt, delayMs, err) => {
                void stateMutex.runExclusive(() => {
                  state.retries++;
                  pushLog(
                    nextKey,
                    'warn',
                    `Retry #${attempt} in ${delayMs}ms (${err instanceof Error ? err.message : String(err)})`
                  );
                  emitState();
                });
              },
            }
          )
        );

        await stateMutex.runExclusive(async () => {
          results.set(nextKey, res);
          state.completed_cases++;
          state.active_workers = Math.max(0, state.active_workers - 1);
          state.active_case_ids = state.active_case_ids.filter((id) => id !== nextKey);
          pushLog(nextKey, 'info', 'Completed plan & evaluation audit');
          if (options.onResult) {
            await options.onResult(nextKey, res);
          }
          emitState();
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await stateMutex.runExclusive(() => {
          if (!options.signal?.aborted) {
            errors.set(nextKey, msg);
            state.failed_cases++;
            pushLog(nextKey, 'error', msg);
          }
          state.active_workers = Math.max(0, state.active_workers - 1);
          state.active_case_ids = state.active_case_ids.filter((id) => id !== nextKey);
          emitState();
        });
      }
    }
  };

  const workerCount = Math.min(concurrency, Math.max(1, uniqueItems.length));
  await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

  await stateMutex.runExclusive(() => {
    state.finished_at = new Date().toISOString();
    state.elapsed_ms = Date.now() - startedMs;
    state.status = options.signal?.aborted
      ? 'cancelled'
      : state.failed_cases > 0 && state.completed_cases === 0
        ? 'failed'
        : 'completed';
    emitState();
  });

  return { state, results, errors };
}
