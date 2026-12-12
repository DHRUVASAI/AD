import { useMemo, useState } from 'react';
import { ArrowRight, BookOpen, Search, X } from 'lucide-react';
import type { CampaignBrief } from '../lib/types';

export interface AppSummary {
  campaigns_count: number;
  scored_requests_count: number;
  sample_requests_count: number;
  ads_count: number;
  deliveries_count: number;
  ab_tests_count: number;
  scored_by_objective: Record<string, number>;
  executed_count: number;
  evaluated_pass_count: number;
  sample_evaluated_count: number;
  sample_exact_match_count: number;
  total_tokens: number;
  total_cost_usd: number;
  gemini_configured: boolean;
}

interface OverviewViewProps {
  summary: AppSummary | null;
  campaigns: CampaignBrief[];
  loading: boolean;
  onSelectCampaign: (campaignId: string) => void;
  onOpenOrchestrator: () => void;
}

export function OverviewView({
  summary,
  campaigns,
  loading,
  onSelectCampaign,
  onOpenOrchestrator,
}: OverviewViewProps) {
  const [search, setSearch] = useState('');
  const [selectedBrief, setSelectedBrief] = useState<CampaignBrief | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return campaigns;
    return campaigns.filter(
      (c) =>
        c.brand.toLowerCase().includes(q) ||
        c.campaign_id.toLowerCase().includes(q) ||
        c.title.toLowerCase().includes(q) ||
        c.summary.toLowerCase().includes(q)
    );
  }, [campaigns, search]);

  return (
    <div className="space-y-6">
      {/* Executive KPI Strip — single flat surface with hairline dividers */}
      <section aria-label="Portfolio summary metrics" className="bg-white border border-slate-200 rounded-md">
        <div className="grid grid-cols-2 lg:grid-cols-5 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
          <div className="p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Client Campaigns</p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900">
              {summary ? summary.campaigns_count : '—'}
            </p>
            <p className="mt-1 text-xs text-slate-500 tabular-nums">
              {summary ? `${summary.ads_count} ads · ${summary.deliveries_count.toLocaleString()} deliveries` : 'Loading corpus'}
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Scored Requests</p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900">
              {summary ? summary.scored_requests_count : '—'}
            </p>
            <p className="mt-1 text-xs text-slate-500 tabular-nums">
              {summary ? `+ ${summary.sample_requests_count} worked samples` : 'Loading CSVs'}
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">A/B Comparisons</p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900">
              {summary ? summary.ab_tests_count : '—'}
            </p>
            <p className="mt-1 text-xs text-slate-500">Completed multi-arm experiments</p>
          </div>
          <div className="p-4">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Agent Runs Completed</p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900">
              {summary ? summary.executed_count : '—'}
            </p>
            <p className="mt-1 text-xs text-slate-500 tabular-nums">
              {summary && summary.executed_count > 0
                ? `${summary.evaluated_pass_count}/${summary.executed_count} rubric PASS`
                : 'Ready to orchestrate'}
            </p>
          </div>
          <div className="p-4 col-span-2 lg:col-span-1">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Gemini Token Usage</p>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900">
              {summary ? summary.total_tokens.toLocaleString() : '—'}
            </p>
            <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
              {summary ? `Est. $${summary.total_cost_usd.toFixed(5)}` : '—'}
            </p>
          </div>
        </div>
      </section>

      {/* Objective distribution bar + quick launch */}
      {summary && (
        <section className="bg-white border border-slate-200 rounded-md px-5 py-4 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <span className="font-semibold text-slate-800">Scored Objective Mix:</span>
            <span className="text-slate-600 tabular-nums">
              Cost per Outcome:{' '}
              <strong className="font-mono text-slate-900">
                {summary.scored_by_objective.cost_per_outcome ?? 0}
              </strong>
            </span>
            <span className="text-slate-600 tabular-nums">
              Net Value:{' '}
              <strong className="font-mono text-slate-900">
                {summary.scored_by_objective.net_value ?? 0}
              </strong>
            </span>
            <span className="text-slate-600 tabular-nums">
              Max Confirmed Outcomes:{' '}
              <strong className="font-mono text-slate-900">
                {summary.scored_by_objective.max_confirmed_outcomes ?? 0}
              </strong>
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenOrchestrator}
            className="inline-flex items-center justify-center gap-2 px-3.5 py-2 text-sm font-semibold text-white bg-[#0F766E] hover:bg-[#0D665F] rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Open Concurrent Orchestrator
            <ArrowRight className="w-4 h-4" />
          </button>
        </section>
      )}

      {/* 30 Client Campaigns Data Grid */}
      <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Client Campaign Portfolio</h2>
            <p className="text-xs text-slate-500">
              All 30 briefs loaded from SQLite and campaign brief markdown files. Select any client to inspect requests.
            </p>
          </div>
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <label htmlFor="campaign-search" className="sr-only">
              Filter campaigns
            </label>
            <input
              id="campaign-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search brand, ID, or objective..."
              className="w-full pl-9 pr-3 py-1.5 text-sm border border-slate-300 rounded bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0F766E]/30 focus:border-[#0F766E]"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <th className="py-2.5 px-4">ID</th>
                <th className="py-2.5 px-4">Client Brand</th>
                <th className="py-2.5 px-4">Campaign Focus</th>
                <th className="py-2.5 px-4 text-right">Ads</th>
                <th className="py-2.5 px-4 text-right">Sample</th>
                <th className="py-2.5 px-4 text-right">Scored</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {loading && campaigns.length === 0 ? (
                Array.from({ length: 8 }).map((_, idx) => (
                  <tr key={idx} className="h-11">
                    <td className="px-4 py-2.5" colSpan={7}>
                      <div className="h-4 bg-slate-100 rounded animate-pulse w-full" />
                    </td>
                  </tr>
                ))
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-500">
                    No client campaigns matched "{search}".
                  </td>
                </tr>
              ) : (
                filtered.map((c) => (
                  <tr key={c.campaign_id} className="hover:bg-slate-50/80 transition-colors">
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-500 whitespace-nowrap">
                      {c.campaign_id}
                    </td>
                    <td className="py-2.5 px-4 font-semibold text-slate-900 whitespace-nowrap">
                      {c.brand}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 max-w-md truncate" title={c.title}>
                      {c.title}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                      {c.ad_count}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                      {c.request_count_sample}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900">
                      {c.request_count_scored}
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => setSelectedBrief(c)}
                          className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 cursor-pointer"
                          aria-label={`Read brief for ${c.brand}`}
                        >
                          <BookOpen className="w-3.5 h-3.5" />
                          Brief
                        </button>
                        <button
                          type="button"
                          onClick={() => onSelectCampaign(c.campaign_id)}
                          className="text-xs font-semibold text-[#0F766E] hover:text-[#0B5A54] inline-flex items-center gap-1 cursor-pointer"
                          aria-label={`Inspect requests for ${c.brand}`}
                        >
                          Inspect
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Campaign Brief Side Drawer / Modal */}
      {selectedBrief && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/40 flex justify-end"
          role="dialog"
          aria-modal="true"
          aria-label={`${selectedBrief.brand} campaign brief`}
        >
          <div className="bg-white w-full max-w-2xl h-full flex flex-col border-l border-slate-200 shadow-xl">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <p className="text-xs font-mono text-slate-500">{selectedBrief.campaign_id}</p>
                <h3 className="text-lg font-bold text-slate-900">
                  {selectedBrief.brand} — {selectedBrief.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedBrief(null)}
                aria-label="Close brief panel"
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-6">
              <pre className="whitespace-pre-wrap text-sm leading-relaxed text-slate-700 font-sans">
                {selectedBrief.markdown}
              </pre>
            </div>
            <div className="px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
              <span className="text-xs text-slate-500">
                {selectedBrief.request_count_sample} sample · {selectedBrief.request_count_scored} scored requests
              </span>
              <button
                type="button"
                onClick={() => {
                  const id = selectedBrief.campaign_id;
                  setSelectedBrief(null);
                  onSelectCampaign(id);
                }}
                className="px-3.5 py-1.5 text-sm font-semibold text-white bg-[#0F766E] hover:bg-[#0D665F] rounded cursor-pointer"
              >
                Open Campaign Requests
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
