import { useState } from 'react';
import { AlertTriangle, Cpu, Layers, Lock, Play, RefreshCw, Square } from 'lucide-react';
import type { BatchJobState } from '../lib/types';

interface OrchestratorViewProps {
  batchState: BatchJobState;
  onJobStarted: () => void;
}

export function OrchestratorView({ batchState, onJobStarted }: OrchestratorViewProps) {
  const [datasetSplit, setDatasetSplit] = useState<'sample' | 'scored'>('sample');
  const [mode, setMode] = useState<'gemini_hybrid' | 'gemini_agent'>('gemini_hybrid');
  const [concurrency, setConcurrency] = useState<number>(4);
  const [limit, setLimit] = useState<number>(6);
  const [skipCompleted, setSkipCompleted] = useState<boolean>(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isRunning = batchState.status === 'running';
  const progressPct =
    batchState.total_cases > 0
      ? Math.min(
          100,
          Math.round(
            ((batchState.completed_cases + batchState.failed_cases) / batchState.total_cases) * 100
          )
        )
      : 0;

  const handleStart = async () => {
    setStarting(true);
    setError(null);
    try {
      const res = await fetch('/api/run/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dataset_split: datasetSplit,
          mode,
          concurrency,
          limit,
          skip_completed: skipCompleted,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to launch concurrent batch job.');
        return;
      }
      onJobStarted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error starting batch.');
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async () => {
    await fetch('/api/run/cancel', { method: 'POST' });
  };

  const handleSplitChange = (nextSplit: 'sample' | 'scored') => {
    setDatasetSplit(nextSplit);
    setLimit(nextSplit === 'sample' ? 10 : 20);
  };

  return (
    <div className="space-y-6">
      {/* Concurrency Configuration Panel */}
      <section className="bg-white border border-slate-200 rounded-md p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-slate-200">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Concurrent Batch Job Orchestrator
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Bounded worker pool with FIFO AsyncMutex ledger protection, per-case deduplication locks, exponential backoff retries, and atomic disk writes.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {isRunning ? (
              <button
                type="button"
                onClick={handleCancel}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded transition-colors cursor-pointer whitespace-nowrap"
              >
                <Square className="w-3.5 h-3.5" />
                Cancel Batch
              </button>
            ) : (
              <button
                type="button"
                disabled={starting}
                onClick={handleStart}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#0D665F] disabled:opacity-60 rounded transition-colors cursor-pointer whitespace-nowrap"
              >
                <Play className="w-3.5 h-3.5" />
                {starting ? 'Starting...' : 'Start Concurrent Run'}
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div>
            <label htmlFor="orch-split" className="block font-semibold text-slate-700 mb-1.5">
              Dataset Split
            </label>
            <select
              id="orch-split"
              disabled={isRunning}
              value={datasetSplit}
              onChange={(e) => handleSplitChange(e.target.value as 'sample' | 'scored')}
              className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white text-slate-900"
            >
              <option value="sample">Sample Requests (37 worked cases)</option>
              <option value="scored">Scored Requests (500 assessment cases)</option>
            </select>
          </div>

          <div>
            <label htmlFor="orch-mode" className="block font-semibold text-slate-700 mb-1.5">
              Gemini Agent Mode
            </label>
            <select
              id="orch-mode"
              disabled={isRunning}
              value={mode}
              onChange={(e) => setMode(e.target.value as 'gemini_hybrid' | 'gemini_agent')}
              className="w-full border border-slate-300 rounded px-2.5 py-2 bg-white text-slate-900"
            >
              <option value="gemini_hybrid">Parallel Multimodal Hybrid (1 call/case)</option>
              <option value="gemini_agent">Full Multi-Turn Tool Calling (2–4 calls/case)</option>
            </select>
          </div>

          <div>
            <label htmlFor="orch-workers" className="block font-semibold text-slate-700 mb-1.5">
              Worker Concurrency ({concurrency} parallel)
            </label>
            <input
              id="orch-workers"
              type="range"
              min={1}
              max={12}
              disabled={isRunning}
              value={concurrency}
              onChange={(e) => setConcurrency(Number(e.target.value))}
              className="w-full accent-[#0F766E] mt-1.5"
            />
            <div className="flex justify-between text-[11px] font-mono text-slate-400">
              <span>1</span>
              <span>6</span>
              <span>12</span>
            </div>
          </div>

          <div>
            <label htmlFor="orch-limit" className="block font-semibold text-slate-700 mb-1.5">
              Cases in Batch (max {datasetSplit === 'sample' ? 37 : 500})
            </label>
            <input
              id="orch-limit"
              type="number"
              min={1}
              max={datasetSplit === 'sample' ? 37 : 500}
              disabled={isRunning}
              value={limit}
              onChange={(e) =>
                setLimit(
                  Math.max(1, Math.min(datasetSplit === 'sample' ? 37 : 500, Number(e.target.value) || 1))
                )
              }
              className="w-full border border-slate-300 rounded px-2.5 py-2 font-mono text-slate-900 bg-white"
            />
          </div>
        </div>

        <div className="flex items-center justify-between flex-wrap gap-3 pt-1">
          <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              disabled={isRunning}
              checked={skipCompleted}
              onChange={(e) => setSkipCompleted(e.target.checked)}
              className="rounded border-slate-300 accent-[#0F766E]"
            />
            Skip cases already executed in this session (idempotent resume)
          </label>
          <span className="text-xs font-mono text-slate-500">
            Active Job: {batchState.job_id} · Status:{' '}
            <strong className="uppercase text-slate-900">{batchState.status}</strong>
          </span>
        </div>

        {error && (
          <div
            role="alert"
            className="p-3 rounded border border-red-200 bg-red-50 text-xs text-red-800 flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
            <span>{error}</span>
          </div>
        )}
      </section>

      {/* Live Progress & Concurrency Safety Metrics */}
      <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="p-5 border-b border-slate-200 space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800">
              Batch Execution Progress ({batchState.completed_cases} completed ·{' '}
              {batchState.failed_cases} failed / {batchState.total_cases} total)
            </span>
            <span className="font-mono font-semibold tabular-nums text-slate-900">
              {progressPct}%
            </span>
          </div>
          <div className="w-full h-2.5 bg-slate-100 rounded overflow-hidden">
            <div
              className={`h-full transition-all duration-300 ${
                batchState.status === 'failed'
                  ? 'bg-red-600'
                  : batchState.status === 'cancelled'
                    ? 'bg-amber-500'
                    : 'bg-[#0F766E]'
              }`}
              style={{ width: `${progressPct}%` }}
            />
          </div>
          {batchState.active_case_ids.length > 0 && (
            <div className="text-xs font-mono text-slate-600">
              In-flight workers:{' '}
              <span className="text-slate-900 font-semibold">
                {batchState.active_case_ids.join(', ')}
              </span>
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
          <div className="p-4">
            <div className="flex items-center gap-1.5 text-xs text-slate-500">
              <Cpu className="w-3.5 h-3.5" />
              Active / Peak Workers
            </div>
            <p className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900">
              {batchState.active_workers} / {batchState.peak_concurrency}
            </p>
            <p className="text-[11px] text-slate-500">Pool limit: {batchState.concurrency}</p>
          </div>
          <div className="p-4">
            <div className="flex items-center gap-1.5 text-xs text-slate-500">
              <Lock className="w-3.5 h-3.5" />
              Mutex Acquisitions
            </div>
            <p className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900">
              {batchState.lock_acquisitions.toLocaleString()}
            </p>
            <p className="text-[11px] text-slate-500">Zero race conditions on shared state</p>
          </div>
          <div className="p-4">
            <div className="flex items-center gap-1.5 text-xs text-slate-500">
              <RefreshCw className="w-3.5 h-3.5" />
              Backoff Retries
            </div>
            <p className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900">
              {batchState.retries}
            </p>
            <p className="text-[11px] text-slate-500">Dedup skips: {batchState.dedup_skips}</p>
          </div>
          <div className="p-4">
            <div className="flex items-center gap-1.5 text-xs text-slate-500">
              <Layers className="w-3.5 h-3.5" />
              Elapsed Time
            </div>
            <p className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900">
              {(batchState.elapsed_ms / 1000).toFixed(1)}s
            </p>
            <p className="text-[11px] text-slate-500 font-mono">
              {batchState.completed_cases > 0 && batchState.elapsed_ms > 0
                ? `${((batchState.completed_cases / batchState.elapsed_ms) * 1000).toFixed(2)} cases/sec`
                : 'Idle'}
            </p>
          </div>
        </div>
      </section>

      {/* Live Execution Event Stream */}
      <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-600">
            Orchestration Execution Log
          </h3>
          <span className="text-xs font-mono text-slate-500">
            {batchState.recent_logs.length} recent events
          </span>
        </div>
        {batchState.recent_logs.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            Start a concurrent batch run above to stream live worker completions, backoff retries, and evaluator results.
          </div>
        ) : (
          <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 font-mono text-xs">
            {batchState.recent_logs.map((log, i) => (
              <div key={`${log.timestamp}-${i}`} className="px-5 py-2 flex items-center gap-4">
                <span className="text-slate-400 shrink-0 tabular-nums">
                  {log.timestamp.slice(11, 19)}
                </span>
                <span className="font-semibold text-slate-800 shrink-0 w-20">{log.case_id}</span>
                <span
                  className={`shrink-0 uppercase text-[10px] font-bold w-12 ${
                    log.level === 'error'
                      ? 'text-red-600'
                      : log.level === 'warn'
                        ? 'text-amber-600'
                        : 'text-emerald-700'
                  }`}
                >
                  {log.level}
                </span>
                <span className="text-slate-600 truncate">{log.message}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
