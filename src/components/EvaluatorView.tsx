import { useEffect, useState } from 'react';
import { CheckCircle2, Download, FileSpreadsheet, FileText, RefreshCw } from 'lucide-react';
import type { CaseEvaluationVerdict, TokenUsageRecord } from '../lib/types';

interface EvaluatePayload {
  mode: 'agent_executed' | 'sample_solver_benchmark';
  executed_count: number;
  summary: {
    total: number;
    pass: number;
    warn: number;
    fail: number;
    avg_score: number;
    sample_ground_truth_total: number;
    sample_exact_matches: number;
  };
  verdicts: CaseEvaluationVerdict[];
  usage: TokenUsageRecord[];
  evaluation_markdown: string;
  usage_markdown: string;
}

interface EvaluatorViewProps {
  refreshSignal: number;
}

type EvalTab = 'verdicts' | 'usage' | 'eval_md' | 'usage_md';

export function EvaluatorView({ refreshSignal }: EvaluatorViewProps) {
  const [data, setData] = useState<EvaluatePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<EvalTab>('verdicts');
  const [verdictFilter, setVerdictFilter] = useState<'ALL' | 'PASS' | 'WARN' | 'FAIL'>('ALL');
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const loadEval = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/evaluate');
      if (res.ok) {
        setData((await res.json()) as EvaluatePayload);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadEval();
  }, [refreshSignal]);

  const triggerDownload = async (url: string, filename: string) => {
    setExportNotice(null);
    const res = await fetch(url);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Export not available yet.' }));
      setExportNotice(err.error || 'Export unavailable.');
      return;
    }
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objUrl);
  };

  const filteredVerdicts = (data?.verdicts ?? []).filter(
    (v) => verdictFilter === 'ALL' || v.overall === verdictFilter
  );

  const totalTokens = (data?.usage ?? []).reduce((s, u) => s + u.total_tokens, 0);
  const totalCost = (data?.usage ?? []).reduce((s, u) => s + u.estimated_cost_usd, 0);

  return (
    <div className="space-y-6">
      {/* Evaluator KPI Strip */}
      <section className="bg-white border border-slate-200 rounded-md">
        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
          <div className="p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
              Rubric Pass Rate
            </p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-emerald-700">
              {data ? `${data.summary.pass} / ${data.summary.total}` : '—'}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {data?.mode === 'agent_executed'
                ? 'Evaluated on live Gemini outputs'
                : 'Sample 37 solver baseline (run batch to eval Gemini)'}
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
              Average Audit Score
            </p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900">
              {data ? `${data.summary.avg_score} / 100` : '—'}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Evidence · Reasoning · Decision pillars
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
              Sample Ground-Truth Match
            </p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900">
              {data && data.summary.sample_ground_truth_total > 0
                ? `${data.summary.sample_exact_matches} / ${data.summary.sample_ground_truth_total}`
                : '—'}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Exact allocation agreement vs sample_output.csv
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
              Tracked Model Usage
            </p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900">
              {totalTokens.toLocaleString()} tok
            </p>
            <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
              {data?.usage.length ?? 0} cases · Est. ${totalCost.toFixed(6)}
            </p>
          </div>
        </div>
      </section>

      {/* Submission Export Controls */}
      <section className="bg-white border border-slate-200 rounded-md p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-900">Submission Artifacts & Reports</h2>
          <p className="text-xs text-slate-500">
            Export UTF-8 LF <code className="font-mono">output.csv</code>,{' '}
            <code className="font-mono">evaluation/evaluation.md</code>, and{' '}
            <code className="font-mono">evaluation/usage_report.md</code> directly from executed agent state.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => triggerDownload('/api/export/output.csv?split=sample', 'output_sample.csv')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#0D665F] rounded cursor-pointer whitespace-nowrap"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            Export Sample CSV
          </button>
          <button
            type="button"
            onClick={() => triggerDownload('/api/export/output.csv?split=scored', 'output.csv')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            Export Scored CSV
          </button>
          <button
            type="button"
            onClick={() => triggerDownload('/api/export/evaluation.md', 'evaluation.md')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded cursor-pointer whitespace-nowrap"
          >
            <FileText className="w-3.5 h-3.5" />
            evaluation.md
          </button>
          <button
            type="button"
            onClick={() => triggerDownload('/api/export/usage_report.md', 'usage_report.md')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded cursor-pointer whitespace-nowrap"
          >
            <FileText className="w-3.5 h-3.5" />
            usage_report.md
          </button>
          <button
            type="button"
            onClick={() => void loadEval()}
            aria-label="Refresh evaluation data"
            className="p-1.5 text-slate-600 hover:text-slate-900 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </section>

      {exportNotice && (
        <div className="p-3 rounded border border-amber-200 bg-amber-50 text-xs text-amber-800">
          {exportNotice}
        </div>
      )}

      {/* Detailed Evaluation Tabs */}
      <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="px-4 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1" role="tablist">
            {(
              [
                { id: 'verdicts', label: `Per-Case Verdicts (${data?.verdicts.length ?? 0})` },
                { id: 'usage', label: `Token Usage (${data?.usage.length ?? 0})` },
                { id: 'eval_md', label: 'evaluation.md' },
                { id: 'usage_md', label: 'usage_report.md' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={activeTab === t.id}
                onClick={() => setActiveTab(t.id)}
                className={`px-3.5 py-2.5 text-xs font-semibold border-b-2 cursor-pointer whitespace-nowrap ${
                  activeTab === t.id
                    ? 'border-[#0F766E] text-[#0F766E]'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {activeTab === 'verdicts' && (
            <div className="flex items-center gap-1 py-1.5 text-xs">
              {(['ALL', 'PASS', 'WARN', 'FAIL'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setVerdictFilter(st)}
                  className={`px-2 py-1 rounded font-mono text-[11px] font-semibold cursor-pointer ${
                    verdictFilter === st
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-200/70'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          )}
        </div>

        {loading && !data ? (
          <div className="p-4 space-y-2.5">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-9 bg-slate-100 rounded animate-pulse w-full" />
            ))}
          </div>
        ) : activeTab === 'verdicts' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[11px]">
                  <th className="py-2.5 px-4">Case ID</th>
                  <th className="py-2.5 px-4">Verdict</th>
                  <th className="py-2.5 px-4 text-right">Evidence</th>
                  <th className="py-2.5 px-4 text-right">Reasoning</th>
                  <th className="py-2.5 px-4 text-right">Decision</th>
                  <th className="py-2.5 px-4">Sample GT</th>
                  <th className="py-2.5 px-4">Audit Summary</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredVerdicts.map((v) => (
                  <tr key={v.case_id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {v.case_id}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span
                        className={`font-mono font-semibold ${
                          v.overall === 'PASS'
                            ? 'text-emerald-700'
                            : v.overall === 'WARN'
                              ? 'text-amber-700'
                              : 'text-red-700'
                        }`}
                      >
                        {v.overall} ({v.overall_score})
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums">{v.evidence.score}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums">{v.reasoning.score}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums">{v.decision.score}</td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      {v.sample_match?.has_ground_truth ? (
                        v.sample_match.allocations_exact_match ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" /> Exact
                          </span>
                        ) : (
                          <span className="text-amber-700 font-mono">
                            Delta ${v.sample_match.unallocated_diff_usd}
                          </span>
                        )
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 max-w-md truncate" title={v.decision.notes.join(' ')}>
                      {v.decision.notes[0] || v.evidence.notes[0]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : activeTab === 'usage' ? (
          data && data.usage.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">
              No Gemini model calls recorded yet. Run a single case in Requests & Workbench or launch a concurrent batch run to track tokens and costs.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left font-mono tabular-nums">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-sans uppercase text-[11px]">
                    <th className="py-2.5 px-4">Case ID</th>
                    <th className="py-2.5 px-4">Model</th>
                    <th className="py-2.5 px-4">Mode</th>
                    <th className="py-2.5 px-4 text-right">Calls</th>
                    <th className="py-2.5 px-4 text-right">Input Tok</th>
                    <th className="py-2.5 px-4 text-right">Output Tok</th>
                    <th className="py-2.5 px-4 text-right">Latency</th>
                    <th className="py-2.5 px-4 text-right">Est. Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(data?.usage ?? []).map((u) => (
                    <tr key={`${u.case_id}-${u.timestamp}`}>
                      <td className="py-2.5 px-4 font-semibold text-slate-900">{u.case_id}</td>
                      <td className="py-2.5 px-4 text-slate-600">{u.model}</td>
                      <td className="py-2.5 px-4 text-slate-600">{u.mode}</td>
                      <td className="py-2.5 px-4 text-right">{u.calls}</td>
                      <td className="py-2.5 px-4 text-right">{u.input_tokens.toLocaleString()}</td>
                      <td className="py-2.5 px-4 text-right">{u.output_tokens.toLocaleString()}</td>
                      <td className="py-2.5 px-4 text-right">{u.latency_ms}ms</td>
                      <td className="py-2.5 px-4 text-right">${u.estimated_cost_usd.toFixed(6)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : activeTab === 'eval_md' ? (
          <pre className="p-5 text-xs font-mono text-slate-800 whitespace-pre-wrap max-h-[540px] overflow-y-auto bg-slate-50/50">
            {data?.evaluation_markdown}
          </pre>
        ) : (
          <pre className="p-5 text-xs font-mono text-slate-800 whitespace-pre-wrap max-h-[540px] overflow-y-auto bg-slate-50/50">
            {data?.usage_markdown}
          </pre>
        )}
      </section>
    </div>
  );
}
