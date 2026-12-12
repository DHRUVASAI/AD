import { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  CheckSquare,
  Cpu,
  FolderKanban,
  Menu,
  Play,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { BatchJobState, CampaignBrief } from './lib/types';
import { EvaluatorView } from './components/EvaluatorView';
import { OrchestratorView } from './components/OrchestratorView';
import { OverviewView, type AppSummary } from './components/OverviewView';
import { WorkbenchView } from './components/WorkbenchView';

type NavSection = 'overview' | 'workbench' | 'orchestrator' | 'evaluator';

const INITIAL_BATCH_STATE: BatchJobState = {
  job_id: 'idle',
  status: 'idle',
  dataset_split: 'sample',
  mode: 'gemini_hybrid',
  concurrency: 4,
  total_cases: 0,
  completed_cases: 0,
  failed_cases: 0,
  active_workers: 0,
  peak_concurrency: 0,
  lock_acquisitions: 0,
  retries: 0,
  dedup_skips: 0,
  started_at: null,
  finished_at: null,
  elapsed_ms: 0,
  active_case_ids: [],
  recent_logs: [],
};

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: typeof FolderKanban }> = [
  { id: 'overview', label: 'Campaigns', icon: FolderKanban },
  { id: 'workbench', label: 'Requests & Agent', icon: SlidersHorizontal },
  { id: 'orchestrator', label: 'Orchestrator', icon: Cpu },
  { id: 'evaluator', label: 'Evaluator & Exports', icon: CheckSquare },
];

export default function App() {
  const [section, setSection] = useState<NavSection>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [summary, setSummary] = useState<AppSummary | null>(null);
  const [campaigns, setCampaigns] = useState<CampaignBrief[]>([]);
  const [loadingInit, setLoadingInit] = useState(true);
  const [selectedCampaignFilter, setSelectedCampaignFilter] = useState<string>('all');
  const [batchState, setBatchState] = useState<BatchJobState>(INITIAL_BATCH_STATE);
  const [evalRefreshSignal, setEvalRefreshSignal] = useState(0);

  const fetchSummaryAndCampaigns = useCallback(async () => {
    try {
      const [sumRes, campRes] = await Promise.all([
        fetch('/api/summary'),
        fetch('/api/campaigns'),
      ]);
      if (sumRes.ok) {
        const s = await sumRes.json();
        setSummary(s);
        if (s.batch_state) setBatchState(s.batch_state);
      }
      if (campRes.ok) {
        const c = await campRes.json();
        setCampaigns(c.campaigns ?? []);
      }
    } finally {
      setLoadingInit(false);
    }
  }, []);

  useEffect(() => {
    void fetchSummaryAndCampaigns();
  }, [fetchSummaryAndCampaigns]);

  // Subscribe to SSE live batch orchestrator stream
  useEffect(() => {
    const evtSource = new EventSource('/api/run/stream');
    evtSource.onmessage = (event) => {
      try {
        const nextState = JSON.parse(event.data) as BatchJobState;
        setBatchState(nextState);
        if (nextState.status === 'completed' || nextState.status === 'cancelled') {
          void fetchSummaryAndCampaigns();
          setEvalRefreshSignal((n) => n + 1);
        }
      } catch {
        // Ignore malformed SSE frames
      }
    };
    return () => {
      evtSource.close();
    };
  }, [fetchSummaryAndCampaigns]);

  const handleSelectCampaign = (campaignId: string) => {
    setSelectedCampaignFilter(campaignId);
    setSection('workbench');
    setMobileNavOpen(false);
  };

  const handleAgentCompleted = () => {
    void fetchSummaryAndCampaigns();
    setEvalRefreshSignal((n) => n + 1);
  };

  const sectionLabel =
    NAV_ITEMS.find((n) => n.id === section)?.label ?? 'Campaigns';

  return (
    <div className="min-h-screen flex bg-[#F8FAFC] text-slate-900">
      {/* Desktop Left Sidebar Navigation (248px) */}
      <aside className="hidden lg:flex lg:flex-col lg:w-62 lg:shrink-0 bg-[#0F172A] text-slate-200 border-r border-slate-800">
        <div className="h-14 px-5 flex items-center gap-2.5 border-b border-slate-800">
          <div className="w-7 h-7 rounded bg-[#0F766E] flex items-center justify-center shrink-0">
            <BarChart3 className="w-4 h-4 text-white" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-bold tracking-tight text-white truncate">
              AdPulse Orchestrate
            </p>
          </div>
        </div>

        <nav aria-label="Primary navigation" className="flex-1 px-3 py-4 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 rounded text-sm font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-white hover:bg-slate-800/50'
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-teal-400' : 'text-slate-400'}`} />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800 text-xs text-slate-400 space-y-1.5">
          <div className="flex items-center justify-between">
            <span>Dataset Corpus</span>
            <span className="font-mono text-slate-200">30 clients</span>
          </div>
          <div className="flex items-center justify-between">
            <span>Model Engine</span>
            <span className="font-mono text-teal-400">gemini-3.5-flash-lite</span>
          </div>
          {batchState.status === 'running' && (
            <div className="pt-1.5 border-t border-slate-800 font-mono text-teal-300">
              Batch: {batchState.completed_cases}/{batchState.total_cases} ({batchState.active_workers}w)
            </div>
          )}
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-64 bg-[#0F172A] text-slate-200 flex flex-col h-full shadow-xl">
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-800">
              <span className="text-sm font-bold text-white">AdPulse Orchestrate</span>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                aria-label="Close navigation menu"
                className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav aria-label="Mobile navigation" className="p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSection(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded text-sm font-medium cursor-pointer ${
                      active ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>
          <button
            type="button"
            aria-label="Dismiss navigation backdrop"
            className="flex-1 bg-slate-900/50"
            onClick={() => setMobileNavOpen(false)}
          />
        </div>
      )}

      {/* Main Content Viewport */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract: Breadcrumb on left, 1 primary CTA on right */}
        <header className="h-14 bg-white border-b border-slate-200 px-4 lg:px-6 flex items-center justify-between gap-4 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-1.5 text-slate-600 hover:text-slate-900 rounded hover:bg-slate-100 cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-400 hidden sm:inline">Budget Review</span>
              <span className="text-slate-300 hidden sm:inline">/</span>
              <h1 className="font-bold text-slate-900 truncate">{sectionLabel}</h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {section === 'orchestrator' ? (
              <button
                type="button"
                onClick={() => setSection('evaluator')}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <CheckSquare className="w-3.5 h-3.5" />
                View Evaluator
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setSection('orchestrator')}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#0D665F] rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                {batchState.status === 'running'
                  ? `Running (${batchState.completed_cases}/${batchState.total_cases})`
                  : 'Run Batch'}
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6 max-w-[1440px] w-full mx-auto">
          {section === 'overview' && (
            <OverviewView
              summary={summary}
              campaigns={campaigns}
              loading={loadingInit}
              onSelectCampaign={handleSelectCampaign}
              onOpenOrchestrator={() => setSection('orchestrator')}
            />
          )}

          {section === 'workbench' && (
            <WorkbenchView
              campaigns={campaigns}
              initialCampaignFilter={selectedCampaignFilter}
              onAgentCompleted={handleAgentCompleted}
            />
          )}

          {section === 'orchestrator' && (
            <OrchestratorView
              batchState={batchState}
              onJobStarted={() => {
                void fetchSummaryAndCampaigns();
              }}
            />
          )}

          {section === 'evaluator' && (
            <EvaluatorView refreshSignal={evalRefreshSignal} />
          )}
        </main>
      </div>
    </div>
  );
}
