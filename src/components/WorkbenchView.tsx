import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Film,
  FlaskConical,
  Image as ImageIcon,
  Loader2,
  Play,
  Search,
  Terminal,
} from 'lucide-react';
import type {
  AgentRunResult,
  CampaignBrief,
  CaseEvaluationVerdict,
  CaseEvidenceBundle,
  MarketingRequest,
  OutputRow,
} from '../lib/types';

export interface EnrichedRequestRow extends MarketingRequest {
  brand: string;
  has_result: boolean;
  verdict: 'PASS' | 'WARN' | 'FAIL' | null;
  verdict_score: number | null;
  sample_exact_match: boolean | null;
  allocated_usd: number | null;
}

interface CaseDetailPayload {
  bundle: CaseEvidenceBundle;
  deterministic_reference: {
    plan: OutputRow;
    placements: Array<{
      ad_id: string;
      scope_id: string;
      spend_usd: number;
      qualifying_outcomes: number | null;
      primary_value: number | null;
      primary_unit: string;
      primary_status: string;
      secondary_value_pct: number | null;
      secondary_status: string;
      secondary_meets_limit: boolean | null;
      max_allocatable_usd: number;
      fundable: boolean;
      ineligible_reasons: string[];
    }>;
    ab_summaries: Array<{
      comparison_id: string;
      is_confounded: boolean;
      held_fixed: string;
      entry: { finding?: string };
      arms: Array<{
        arm_id: string;
        ad_ids: string[];
        spend_usd: number;
        qualifying_outcomes: number | null;
        cost_per_outcome: number | null;
        secondary_value_pct: number | null;
        secondary_meets_limit: boolean | null;
        secondary_status: string;
      }>;
    }>;
    video_insights: Array<{
      segment_report_id: string;
      delivery_id: string;
      ad_id: string;
      timestamp_window: string;
      retention_pct: number;
      cta_clicks: number | null;
      cta_rate_pct: number | null;
    }>;
    evaluation: CaseEvaluationVerdict;
  };
  agent_run: AgentRunResult | null;
}

interface WorkbenchViewProps {
  campaigns: CampaignBrief[];
  initialCampaignFilter: string;
  onAgentCompleted: () => void;
}

type DetailTab = 'plan' | 'evidence' | 'media' | 'trace';

export function WorkbenchView({
  campaigns,
  initialCampaignFilter,
  onAgentCompleted,
}: WorkbenchViewProps) {
  const [splitFilter, setSplitFilter] = useState<'sample' | 'scored'>('sample');
  const [campaignFilter, setCampaignFilter] = useState<string>(initialCampaignFilter || 'all');
  const [objectiveFilter, setObjectiveFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [cases, setCases] = useState<EnrichedRequestRow[]>([]);
  const [loadingList, setLoadingList] = useState(true);

  const [selectedCaseId, setSelectedCaseId] = useState<string>('case_01');
  const [detail, setDetail] = useState<CaseDetailPayload | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [activeTab, setActiveTab] = useState<DetailTab>('plan');

  const [agentMode, setAgentMode] = useState<'gemini_agent' | 'gemini_hybrid'>('gemini_agent');
  const [runningAgent, setRunningAgent] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  useEffect(() => {
    if (initialCampaignFilter && initialCampaignFilter !== 'all') {
      setCampaignFilter(initialCampaignFilter);
      setSplitFilter('scored');
    }
  }, [initialCampaignFilter]);

  const fetchCases = async () => {
    setLoadingList(true);
    try {
      const params = new URLSearchParams({ split: splitFilter });
      if (campaignFilter !== 'all') params.set('campaign_id', campaignFilter);
      if (objectiveFilter !== 'all') params.set('objective', objectiveFilter);
      if (searchQuery.trim()) params.set('q', searchQuery.trim());
      const res = await fetch(`/api/cases?${params.toString()}`);
      const data = await res.json();
      const rows = (data.cases ?? []) as EnrichedRequestRow[];
      setCases(rows);
      if (rows.length > 0 && !rows.some((r) => r.case_id === selectedCaseId)) {
        setSelectedCaseId(rows[0].case_id);
      }
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    void fetchCases();
  }, [splitFilter, campaignFilter, objectiveFilter, searchQuery]);

  const fetchDetail = async (caseId: string) => {
    if (!caseId) return;
    setLoadingDetail(true);
    setRunError(null);
    try {
      const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}`);
      if (res.ok) {
        const data = (await res.json()) as CaseDetailPayload;
        setDetail(data);
      }
    } finally {
      setLoadingDetail(false);
    }
  };

  useEffect(() => {
    if (selectedCaseId) {
      void fetchDetail(selectedCaseId);
    }
  }, [selectedCaseId]);

  const handleRunAgent = async () => {
    if (!selectedCaseId || runningAgent) return;
    setRunningAgent(true);
    setRunError(null);
    try {
      const res = await fetch('/api/run/single', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ case_id: selectedCaseId, mode: agentMode }),
      });
      const data = await res.json();
      if (!res.ok) {
        setRunError(data.error || 'Agent execution failed.');
        return;
      }
      await fetchDetail(selectedCaseId);
      await fetchCases();
      onAgentCompleted();
      setActiveTab('plan');
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Network error invoking agent.');
    } finally {
      setRunningAgent(false);
    }
  };

  const activePlan = detail?.agent_run?.output ?? detail?.deterministic_reference.plan ?? null;
  const activeEval = detail?.agent_run?.evaluation ?? detail?.deterministic_reference.evaluation ?? null;
  const isGeminiPlan = Boolean(detail?.agent_run);

  const visibleCases = useMemo(() => cases.slice(0, 120), [cases]);

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
      {/* Left Pane: Marketing Request Queue */}
      <section className="xl:col-span-4 bg-white border border-slate-200 rounded-md flex flex-col overflow-hidden">
        <div className="p-3.5 border-b border-slate-200 space-y-2.5 bg-slate-50/70">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex rounded border border-slate-300 bg-white overflow-hidden">
              <button
                type="button"
                onClick={() => setSplitFilter('sample')}
                className={`px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                  splitFilter === 'sample'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                Sample (37)
              </button>
              <button
                type="button"
                onClick={() => setSplitFilter('scored')}
                className={`px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                  splitFilter === 'scored'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                Scored (500)
              </button>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {cases.length} shown
            </span>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <label htmlFor="case-search" className="sr-only">
              Search cases
            </label>
            <input
              id="case-search"
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter case_id, event, or question..."
              className="w-full pl-8 pr-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0F766E]/30 focus:border-[#0F766E]"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <select
              aria-label="Filter by campaign"
              value={campaignFilter}
              onChange={(e) => setCampaignFilter(e.target.value)}
              className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-700"
            >
              <option value="all">All 30 Campaigns</option>
              {campaigns.map((c) => (
                <option key={c.campaign_id} value={c.campaign_id}>
                  {c.brand} ({c.campaign_id})
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by objective"
              value={objectiveFilter}
              onChange={(e) => setObjectiveFilter(e.target.value)}
              className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white text-slate-700"
            >
              <option value="all">All Objectives</option>
              <option value="cost_per_outcome">cost_per_outcome</option>
              <option value="max_confirmed_outcomes">max_confirmed_outcomes</option>
              <option value="net_value">net_value</option>
            </select>
          </div>
        </div>

        <div className="max-h-[680px] overflow-y-auto divide-y divide-slate-100">
          {loadingList && cases.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">Loading requests...</div>
          ) : visibleCases.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              No marketing requests match the current filters.
            </div>
          ) : (
            visibleCases.map((c) => {
              const active = c.case_id === selectedCaseId;
              return (
                <button
                  key={c.case_id}
                  type="button"
                  onClick={() => setSelectedCaseId(c.case_id)}
                  className={`w-full text-left px-4 py-3 transition-colors cursor-pointer block ${
                    active ? 'bg-teal-50/70' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-slate-900">
                      {c.case_id} · {c.brand}
                    </span>
                    <span className="font-mono text-xs tabular-nums font-medium text-slate-700">
                      ${c.budget_usd}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-600 line-clamp-2">{c.question}</p>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500 font-mono">
                    <span>
                      {c.objective} · {c.secondary_operator}
                      {c.secondary_limit_pct}%
                    </span>
                    {c.verdict ? (
                      <span
                        className={`font-semibold ${
                          c.verdict === 'PASS'
                            ? 'text-emerald-700'
                            : c.verdict === 'WARN'
                              ? 'text-amber-700'
                              : 'text-red-700'
                        }`}
                      >
                        AI {c.verdict}
                      </span>
                    ) : (
                      <span>as_of {c.as_of}</span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* Right Pane: Case Evidence & Agent Workbench */}
      <section className="xl:col-span-8 space-y-4">
        {loadingDetail || !detail ? (
          <div className="bg-white border border-slate-200 rounded-md p-10 text-center text-sm text-slate-500">
            Loading SQLite evidence bundle for {selectedCaseId}...
          </div>
        ) : (
          <>
            {/* Case Header & Agent Action Bar */}
            <div className="bg-white border border-slate-200 rounded-md p-5">
              <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
                <div className="space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono text-slate-500">
                    <span className="font-semibold text-slate-900">{detail.bundle.request.case_id}</span>
                    <span>{detail.bundle.request.campaign_id}</span>
                    <span>Cutoff: {detail.bundle.request.as_of}</span>
                    <span>Deadline: {detail.bundle.request.decision_deadline}</span>
                  </div>
                  <h2 className="text-lg font-bold text-slate-900">
                    {detail.bundle.brief?.brand ?? detail.bundle.request.campaign_id} — Budget Review ($
                    {detail.bundle.request.budget_usd})
                  </h2>
                  <p className="text-sm text-slate-700 leading-relaxed">
                    {detail.bundle.request.question}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <select
                    aria-label="Gemini agent execution mode"
                    value={agentMode}
                    onChange={(e) =>
                      setAgentMode(e.target.value as 'gemini_agent' | 'gemini_hybrid')
                    }
                    className="text-xs border border-slate-300 rounded px-2.5 py-2 bg-white text-slate-700 font-medium"
                  >
                    <option value="gemini_agent">Full Tool-Calling Agent</option>
                    <option value="gemini_hybrid">Fast Hybrid Multimodal</option>
                  </select>
                  <button
                    type="button"
                    disabled={runningAgent}
                    onClick={handleRunAgent}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#0D665F] disabled:opacity-60 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {runningAgent ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Running Gemini...
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        Run Gemini Agent
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Request Constraint Strip */}
              <div className="mt-4 pt-3.5 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-5 gap-y-3 text-xs">
                <div className="min-w-0">
                  <span className="text-slate-500 block">Primary Objective</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {detail.bundle.request.objective}
                  </span>
                </div>
                <div className="min-w-0">
                  <span className="text-slate-500 block">Qualifying Event</span>
                  <span
                    className="font-mono text-[11px] text-slate-800 block truncate"
                    title={detail.bundle.request.success_event}
                  >
                    {detail.bundle.request.success_event}
                  </span>
                </div>
                <div className="min-w-0">
                  <span className="text-slate-500 block">Secondary Guardrail</span>
                  <span
                    className="font-mono text-[11px] font-semibold text-slate-900 block truncate"
                    title={`${detail.bundle.request.secondary_metric} ${detail.bundle.request.secondary_operator} ${detail.bundle.request.secondary_limit_pct}%`}
                  >
                    {detail.bundle.request.secondary_metric}{' '}
                    {detail.bundle.request.secondary_operator}{' '}
                    {detail.bundle.request.secondary_limit_pct}%
                  </span>
                </div>
                <div className="min-w-0">
                  <span className="text-slate-500 block">Budget / Value Terms</span>
                  <span className="font-mono font-semibold text-slate-900 tabular-nums">
                    ${detail.bundle.request.budget_usd}
                    {detail.bundle.request.outcome_value_usd != null
                      ? ` · Val $${detail.bundle.request.outcome_value_usd}`
                      : ''}
                    {detail.bundle.request.incentive_cost_usd != null
                      ? ` · Inc -$${detail.bundle.request.incentive_cost_usd}`
                      : ''}
                  </span>
                </div>
              </div>

              {runError && (
                <div
                  role="alert"
                  className="mt-4 p-3 rounded border border-red-200 bg-red-50 text-xs text-red-800 flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                  <span>{runError}</span>
                </div>
              )}
            </div>

            {/* Sub-Navigation Tabs */}
            <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
              <div className="border-b border-slate-200 px-4 flex items-center justify-between flex-wrap gap-2 bg-slate-50/60">
                <div className="flex items-center gap-1" role="tablist">
                  {(
                    [
                      { id: 'plan', label: isGeminiPlan ? 'Gemini Plan & Eval' : 'Solver Plan Preview' },
                      {
                        id: 'evidence',
                        label: `SQLite Evidence (${detail.deterministic_reference.placements.length})`,
                      },
                      {
                        id: 'media',
                        label: `Creatives & Video (${detail.bundle.ads.length})`,
                      },
                      {
                        id: 'trace',
                        label: `Agent Trace (${detail.agent_run?.traces.length ?? 0})`,
                      },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === t.id}
                      onClick={() => setActiveTab(t.id)}
                      className={`px-3.5 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                        activeTab === t.id
                          ? 'border-[#0F766E] text-[#0F766E]'
                          : 'border-transparent text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>

                {activeEval && (
                  <div className="text-xs font-mono flex items-center gap-3 py-1.5">
                    <span className="text-slate-500">
                      Source:{' '}
                      <strong className="text-slate-800">
                        {isGeminiPlan ? detail.agent_run?.usage.model : 'Deterministic Baseline'}
                      </strong>
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded font-semibold ${
                        activeEval.overall === 'PASS'
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : activeEval.overall === 'WARN'
                            ? 'bg-amber-50 text-amber-700 border border-amber-200'
                            : 'bg-red-50 text-red-700 border border-red-200'
                      }`}
                    >
                      {activeEval.overall} ({activeEval.overall_score}/100)
                    </span>
                  </div>
                )}
              </div>

              {/* TAB 1: CAMPAIGN PLAN & EVALUATOR */}
              {activeTab === 'plan' && activePlan && (
                <div className="p-5 space-y-5">
                  {/* Allocations Table */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div className="md:col-span-2 border border-slate-200 rounded overflow-hidden">
                      <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                        <span className="text-xs font-semibold text-slate-700">
                          Recommended Allocations
                        </span>
                        <span className="text-xs font-mono tabular-nums text-slate-600">
                          Unallocated: <strong className="text-slate-900">${activePlan.unallocated_budget_usd}</strong>
                        </span>
                      </div>
                      {activePlan.allocations.length === 0 ? (
                        <div className="p-4 text-xs text-slate-500">
                          $0 allocated — full ${activePlan.unallocated_budget_usd} held unallocated due to pending, failing, capped, or ineligible placements.
                        </div>
                      ) : (
                        <table className="w-full text-xs text-left">
                          <thead>
                            <tr className="border-b border-slate-100 text-slate-500">
                              <th className="py-2 px-3.5">Ad Variant</th>
                              <th className="py-2 px-3.5">Scope</th>
                              <th className="py-2 px-3.5 text-right">Allocation (USD)</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 font-mono">
                            {activePlan.allocations.map((a, idx) => (
                              <tr key={`${a.ad_variant_id}-${a.scope.scope_id}-${idx}`}>
                                <td className="py-2 px-3.5 font-semibold text-slate-900">
                                  {a.ad_variant_id}
                                </td>
                                <td className="py-2 px-3.5 text-slate-600">{a.scope.scope_id}</td>
                                <td className="py-2 px-3.5 text-right font-semibold text-emerald-700 tabular-nums">
                                  ${a.allocation_usd}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>

                    {/* Evaluator Pillar Scores */}
                    {activeEval && (
                      <div className="border border-slate-200 rounded p-3.5 space-y-2.5">
                        <p className="text-xs font-semibold text-slate-800">Evaluator Audit</p>
                        <div className="space-y-1.5 text-xs">
                          <div className="flex justify-between">
                            <span className="text-slate-600">Evidence</span>
                            <span className="font-mono font-semibold text-slate-900 tabular-nums">
                              {activeEval.evidence.score}/100
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-600">Reasoning</span>
                            <span className="font-mono font-semibold text-slate-900 tabular-nums">
                              {activeEval.reasoning.score}/100
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-600">Decision</span>
                            <span className="font-mono font-semibold text-slate-900 tabular-nums">
                              {activeEval.decision.score}/100
                            </span>
                          </div>
                        </div>
                        {activeEval.sample_match?.has_ground_truth && (
                          <div className="pt-2 border-t border-slate-100 text-xs flex items-center gap-1.5">
                            {activeEval.sample_match.allocations_exact_match ? (
                              <>
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                <span className="font-medium text-emerald-700">
                                  Exact match vs sample_output.csv
                                </span>
                              </>
                            ) : (
                              <>
                                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                                <span className="text-amber-700">
                                  Differs from ground truth (${activeEval.sample_match.unallocated_diff_usd} delta)
                                </span>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Rationale */}
                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      Executive Rationale
                    </p>
                    <p className="mt-1 text-sm text-slate-800 leading-relaxed">
                      {activePlan.rationale}
                    </p>
                  </div>

                  {/* Creative Recommendations & Comparisons */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="border border-slate-200 rounded p-3.5">
                      <p className="text-xs font-semibold text-slate-800 mb-2">
                        Creative Recommendations ({activePlan.creative_recommendations.length})
                      </p>
                      {activePlan.creative_recommendations.length === 0 ? (
                        <p className="text-xs text-slate-500">
                          No creative edits required for this plan.
                        </p>
                      ) : (
                        <ul className="space-y-2.5 text-xs">
                          {activePlan.creative_recommendations.map((cr, idx) => (
                            <li key={idx} className="pb-2 border-b border-slate-100 last:border-0 last:pb-0">
                              <div className="font-mono text-[11px] text-slate-500">
                                {cr.ad_variant_id ?? 'new_creative'} · {cr.element}
                                {cr.reference ? ` · ref: ${cr.reference}` : ''}
                              </div>
                              <p className="mt-0.5 text-slate-800">{cr.proposed_change}</p>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="border border-slate-200 rounded p-3.5">
                      <p className="text-xs font-semibold text-slate-800 mb-2">
                        A/B Comparisons & Proposed Tests ({activePlan.comparisons.length})
                      </p>
                      {activePlan.comparisons.length === 0 ? (
                        <p className="text-xs text-slate-500">No A/B comparisons recorded or proposed.</p>
                      ) : (
                        <ul className="space-y-2.5 text-xs">
                          {activePlan.comparisons.map((comp, idx) => (
                            <li key={idx} className="pb-2 border-b border-slate-100 last:border-0 last:pb-0">
                              <div className="flex items-center justify-between font-mono text-[11px]">
                                <span className="font-semibold text-slate-800">
                                  {comp.status.toUpperCase()} {comp.comparison_id ?? '(proposed)'}
                                </span>
                                <span className="text-slate-500">{comp.arms.join(' vs ')}</span>
                              </div>
                              <p className="mt-0.5 text-slate-700">
                                {comp.finding || comp.decision_rule}
                              </p>
                              {comp.estimated_cost_usd != null && (
                                <p className="mt-1 font-mono text-[11px] text-slate-600">
                                  Test cost: ${comp.estimated_cost_usd} · Available: $
                                  {comp.available_for_test_usd} · Fits budget:{' '}
                                  {String(comp.fits_budget)}
                                </p>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>

                  {/* Sample Ground Truth Comparison Block if present */}
                  {detail.bundle.sample_ground_truth && (
                    <div className="border border-slate-200 rounded p-3.5 bg-slate-50/50">
                      <p className="text-xs font-semibold text-slate-800">
                        Reference Ground Truth (`sample_output.csv`)
                      </p>
                      <p className="mt-1 text-xs text-slate-700">
                        {detail.bundle.sample_ground_truth.rationale}
                      </p>
                      <p className="mt-1.5 font-mono text-[11px] text-slate-600">
                        Allocations:{' '}
                        {JSON.stringify(detail.bundle.sample_ground_truth.allocations)} ·
                        Unallocated: ${detail.bundle.sample_ground_truth.unallocated_budget_usd}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* TAB 2: SQLITE EVIDENCE */}
              {activeTab === 'evidence' && (
                <div className="p-5 space-y-5">
                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">
                      Cutoff-Evaluated Placements (as_of {detail.bundle.request.as_of})
                    </h3>
                    <div className="overflow-x-auto border border-slate-200 rounded">
                      <table className="w-full text-xs text-left">
                        <thead>
                          <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                            <th className="py-2 px-3">Ad / Scope</th>
                            <th className="py-2 px-3 text-right">Spend</th>
                            <th className="py-2 px-3 text-right">Outcomes</th>
                            <th className="py-2 px-3 text-right">Primary</th>
                            <th className="py-2 px-3 text-right">Secondary</th>
                            <th className="py-2 px-3 text-right">Cap</th>
                            <th className="py-2 px-3">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                          {detail.deterministic_reference.placements.map((p) => (
                            <tr key={`${p.scope_id}-${p.ad_id}`}>
                              <td className="py-2 px-3 text-slate-900">
                                <span className="font-semibold">{p.ad_id}</span>
                                <span className="text-slate-400"> / </span>
                                <span className="text-slate-600">{p.scope_id}</span>
                              </td>
                              <td className="py-2 px-3 text-right">${p.spend_usd}</td>
                              <td className="py-2 px-3 text-right">
                                {p.qualifying_outcomes ?? 'pending'}
                              </td>
                              <td className="py-2 px-3 text-right">
                                {p.primary_value !== null
                                  ? `${p.primary_unit === 'USD' ? '$' : ''}${p.primary_value}`
                                  : p.primary_status}
                              </td>
                              <td className="py-2 px-3 text-right">
                                <span
                                  className={
                                    p.secondary_meets_limit === true
                                      ? 'text-emerald-700 font-semibold'
                                      : p.secondary_meets_limit === false
                                        ? 'text-red-700 font-semibold'
                                        : 'text-amber-700'
                                  }
                                >
                                  {p.secondary_value_pct !== null
                                    ? `${p.secondary_value_pct}%`
                                    : p.secondary_status}
                                </span>
                              </td>
                              <td className="py-2 px-3 text-right">${p.max_allocatable_usd}</td>
                              <td className="py-2 px-3 font-sans">
                                {p.fundable ? (
                                  <span className="text-emerald-700 font-medium">Fundable</span>
                                ) : (
                                  <span
                                    className="text-slate-500"
                                    title={p.ineligible_reasons.join(' ')}
                                  >
                                    {p.ineligible_reasons[0] ?? 'Blocked'}
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* A/B Tests & Video Segments */}
                  {detail.deterministic_reference.ab_summaries.length > 0 && (
                    <div>
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1.5">
                        <FlaskConical className="w-3.5 h-3.5" />
                        Completed A/B Tests
                      </h3>
                      <div className="space-y-2.5">
                        {detail.deterministic_reference.ab_summaries.map((ab) => (
                          <div
                            key={ab.comparison_id}
                            className="border border-slate-200 rounded p-3 text-xs space-y-1"
                          >
                            <div className="flex items-center justify-between font-mono">
                              <span className="font-semibold text-slate-900">
                                {ab.comparison_id}
                              </span>
                              {ab.is_confounded && (
                                <span className="text-amber-700 font-semibold">
                                  Multi-variable / Confounded
                                </span>
                              )}
                            </div>
                            <p className="text-slate-700">{ab.entry.finding}</p>
                            <p className="text-slate-500">Held fixed: {ab.held_fixed}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {detail.deterministic_reference.video_insights.length > 0 && (
                    <div>
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1.5">
                        <Film className="w-3.5 h-3.5" />
                        Video Segment Retention & CTA Metrics
                      </h3>
                      <div className="overflow-x-auto border border-slate-200 rounded">
                        <table className="w-full text-xs text-left font-mono tabular-nums">
                          <thead>
                            <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-sans">
                              <th className="py-2 px-3">Segment ID</th>
                              <th className="py-2 px-3">Ad</th>
                              <th className="py-2 px-3">Window</th>
                              <th className="py-2 px-3 text-right">Retention</th>
                              <th className="py-2 px-3 text-right">CTA Clicks</th>
                              <th className="py-2 px-3 text-right">CTA Rate</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {detail.deterministic_reference.video_insights.map((v) => (
                              <tr key={v.segment_report_id}>
                                <td className="py-2 px-3 text-slate-600">{v.segment_report_id}</td>
                                <td className="py-2 px-3 font-semibold text-slate-900">{v.ad_id}</td>
                                <td className="py-2 px-3">{v.timestamp_window}</td>
                                <td className="py-2 px-3 text-right">{v.retention_pct}%</td>
                                <td className="py-2 px-3 text-right">{v.cta_clicks ?? '—'}</td>
                                <td className="py-2 px-3 text-right font-semibold text-[#0F766E]">
                                  {v.cta_rate_pct !== null ? `${v.cta_rate_pct}%` : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: CREATIVE MEDIA (Real Images & Videos from dataset_repo/dataset/media) */}
              {activeTab === 'media' && (
                <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
                  {detail.bundle.ads.map((ad) => {
                    const isVideo = /\.mp4$/i.test(ad.media_path);
                    const isImage = /\.(jpe?g|png|webp)$/i.test(ad.media_path);
                    const cleanPath = ad.media_path.replace(/^media\//, '');
                    const mediaUrl = `/api/media/${cleanPath}`;
                    return (
                      <div
                        key={ad.ad_id}
                        className="border border-slate-200 rounded overflow-hidden flex flex-col bg-white"
                      >
                        <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                          <span className="font-mono text-xs font-semibold text-slate-900">
                            {ad.ad_id}
                          </span>
                          <span className="text-[11px] font-mono text-slate-500 inline-flex items-center gap-1">
                            {isVideo ? (
                              <>
                                <Film className="w-3 h-3" /> MP4 Video
                              </>
                            ) : isImage ? (
                              <>
                                <ImageIcon className="w-3 h-3" /> Image Creative
                              </>
                            ) : (
                              'Text Only'
                            )}
                          </span>
                        </div>

                        {isVideo ? (
                          <div className="bg-slate-950 aspect-video flex items-center justify-center">
                            <video
                              src={mediaUrl}
                              controls
                              preload="metadata"
                              className="w-full h-full object-contain"
                            />
                          </div>
                        ) : isImage ? (
                          <div className="bg-slate-100 aspect-[4/3] flex items-center justify-center overflow-hidden">
                            <img
                              src={mediaUrl}
                              alt={`${ad.brand} ${ad.ad_id} creative`}
                              className="w-full h-full object-contain"
                              loading="lazy"
                            />
                          </div>
                        ) : (
                          <div className="bg-slate-50 py-8 px-4 text-center text-xs text-slate-500 border-b border-slate-100">
                            Text-only ad variant (no visual attachment)
                          </div>
                        )}

                        <div className="p-3.5 space-y-2 text-xs flex-1">
                          <p className="text-slate-800 leading-relaxed">
                            {ad.ad_copy || '(No ad copy recorded)'}
                          </p>
                          <div className="pt-1 flex items-center justify-between text-[11px] text-slate-500 font-mono">
                            <span>CTA: {ad.cta || 'None'}</span>
                            <span className="truncate max-w-[180px]" title={ad.media_path}>
                              {ad.media_path || 'text-only'}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* TAB 4: GEMINI TOOL CALL TRACE */}
              {activeTab === 'trace' && (
                <div className="p-5">
                  {!detail.agent_run ? (
                    <div className="py-8 text-center space-y-3">
                      <Terminal className="w-6 h-6 text-slate-400 mx-auto" />
                      <p className="text-sm text-slate-600">
                        No Gemini agent run recorded for {detail.bundle.request.case_id} yet.
                      </p>
                      <button
                        type="button"
                        onClick={handleRunAgent}
                        disabled={runningAgent}
                        className="px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#0D665F] rounded cursor-pointer"
                      >
                        Run Gemini Agent on {detail.bundle.request.case_id}
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs font-mono text-slate-600 pb-3 border-b border-slate-200">
                        <span>Model: {detail.agent_run.usage.model}</span>
                        <span>Calls: {detail.agent_run.usage.calls}</span>
                        <span>
                          Tokens: {detail.agent_run.usage.input_tokens.toLocaleString()} in /{' '}
                          {detail.agent_run.usage.output_tokens.toLocaleString()} out
                        </span>
                        <span>Latency: {detail.agent_run.usage.latency_ms}ms</span>
                        <span>Est. Cost: ${detail.agent_run.usage.estimated_cost_usd.toFixed(6)}</span>
                      </div>
                      <ol className="space-y-2.5">
                        {detail.agent_run.traces.map((t) => (
                          <li
                            key={t.step}
                            className="border border-slate-200 rounded p-3 text-xs flex items-start justify-between gap-3"
                          >
                            <div className="space-y-0.5">
                              <div className="font-mono font-semibold text-slate-900">
                                {t.step}. {t.tool}({JSON.stringify(t.args)})
                              </div>
                              <p className="text-slate-600">{t.summary}</p>
                            </div>
                            <span className="font-mono text-[11px] text-slate-400 shrink-0 inline-flex items-center gap-1">
                              <Clock className="w-3 h-3" />
                              {t.duration_ms}ms
                            </span>
                          </li>
                        ))}
                      </ol>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
