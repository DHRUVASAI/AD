import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncMutex, PerKeyLock, runConcurrentBatch } from './orchestrator';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('AsyncMutex prevents race conditions under 40 concurrent read-modify-write tasks', async () => {
  const mutex = new AsyncMutex();
  let sharedCounter = 0;

  await Promise.all(
    Array.from({ length: 40 }, () =>
      mutex.runExclusive(async () => {
        const snapshot = sharedCounter;
        await sleep(Math.floor(Math.random() * 4));
        sharedCounter = snapshot + 1;
      })
    )
  );

  assert.equal(sharedCounter, 40);
  assert.equal(mutex.acquisitions, 40);
});

test('PerKeyLock serializes overlapping executions for identical keys while allowing distinct keys in parallel', async () => {
  const lock = new PerKeyLock();
  let overlapDetected = false;
  let activeForCase1 = 0;

  const task = async (key: string) =>
    lock.runForKey(key, async () => {
      if (key === 'case_01') {
        activeForCase1++;
        if (activeForCase1 > 1) overlapDetected = true;
        await sleep(15);
        activeForCase1--;
      } else {
        await sleep(5);
      }
      return key;
    });

  await Promise.all([task('case_01'), task('case_01'), task('case_01'), task('case_02')]);
  assert.equal(overlapDetected, false);
  assert.equal(lock.activeKeyCount, 2);
});

test('runConcurrentBatch bounds concurrency, deduplicates inputs, and retries transient errors', async () => {
  const items = [
    ...Array.from({ length: 12 }, (_, i) => ({ id: `case_${i + 1}` })),
    { id: 'case_1' }, // duplicate
    { id: 'case_2' }, // duplicate
  ];

  let failedOnce = false;
  let observedMaxConcurrent = 0;
  let currentConcurrent = 0;

  const { state, results, errors } = await runConcurrentBatch({
    jobId: 'test_job_1',
    datasetSplit: 'sample',
    mode: 'gemini_hybrid',
    items,
    getKey: (it) => it.id,
    concurrency: 3,
    maxRetries: 2,
    baseDelayMs: 10,
    worker: async (it) => {
      currentConcurrent++;
      observedMaxConcurrent = Math.max(observedMaxConcurrent, currentConcurrent);
      try {
        await sleep(12);
        if (it.id === 'case_5' && !failedOnce) {
          failedOnce = true;
          throw new Error('HTTP 429 rate limit exceeded');
        }
        return `done:${it.id}`;
      } finally {
        currentConcurrent--;
      }
    },
  });

  assert.equal(state.status, 'completed');
  assert.equal(state.total_cases, 12);
  assert.equal(state.dedup_skips, 2);
  assert.equal(state.completed_cases, 12);
  assert.equal(state.failed_cases, 0);
  assert.equal(state.retries, 1);
  assert.ok(observedMaxConcurrent <= 3, `Expected max concurrency <= 3, got ${observedMaxConcurrent}`);
  assert.ok(state.peak_concurrency <= 3);
  assert.equal(results.size, 12);
  assert.equal(errors.size, 0);
});

test('runConcurrentBatch supports graceful AbortSignal cancellation', async () => {
  const controller = new AbortController();
  const items = Array.from({ length: 10 }, (_, i) => ({ id: `case_${i + 1}` }));

  const runPromise = runConcurrentBatch({
    jobId: 'test_cancel',
    datasetSplit: 'scored',
    mode: 'gemini_hybrid',
    items,
    getKey: (it) => it.id,
    concurrency: 2,
    signal: controller.signal,
    worker: async (it) => {
      await sleep(25);
      return it.id;
    },
  });

  await sleep(30);
  controller.abort();
  const { state } = await runPromise;

  assert.equal(state.status, 'cancelled');
  assert.ok(state.completed_cases < 10);
});
