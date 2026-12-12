export type ObjectiveType = 'cost_per_outcome' | 'max_confirmed_outcomes' | 'net_value';
export type SecondaryOperator = '<=' | '>=';
export type MetricStatus = 'confirmed' | 'pending' | 'unavailable' | 'partial_window' | 'projected';

export interface MarketingRequest {
  case_id: string;
  campaign_id: string;
  question: string;
  as_of: string;
  decision_deadline: string;
  budget_usd: number;
  objective: ObjectiveType;
  success_event: string;
  outcome_value_usd: number | null;
  incentive_cost_usd: number | null;
  secondary_metric: string;
  secondary_operator: SecondaryOperator;
  secondary_limit_pct: number;
  dataset_split: 'sample' | 'scored';
}

export interface CampaignBrief {
  campaign_id: string;
  slug: string;
  brand: string;
  title: string;
  markdown: string;
  summary: string;
  total_budget_note: string;
  request_count_scored: number;
  request_count_sample: number;
  ad_count: number;
}

export interface AdRecord {
  ad_id: string;
  campaign_id: string;
  ad_copy: string | null;
  cta: string | null;
  media_path: string;
  ad_source: 'campaign' | 'peer';
  brand: string;
}

export interface CaseScopeRecord {
  scope_id: string;
  case_id: string | null;
  country: string;
  region: string | null;
  audience: string;
  platform: string;
  channel: string;
  device: string | null;
  os: string | null;
  language: string | null;
  age_band: string | null;
  eligible: number | null; // 0 | 1 | null
  max_spend_usd: number | null;
}

export interface DeliveryRecord {
  delivery_id: string;
  scope_id: string;
  delivery_date: string;
  impressions: number;
  clicks: number;
  interactions: number | null;
  video_starts: number | null;
  spend_usd: number;
  ad_id: string;
}

export interface OutcomeReportRecord {
  report_id: string;
  delivery_id: string;
  event: string;
  stage: 'funnel' | 'outcome';
  count: number | null;
  reported_on: string;
  settles_on: string | null;
  measurement_definition: string | null;
}

export interface SecondaryReportRecord {
  report_id: string;
  delivery_id: string;
  metric: string;
  numerator: number | null;
  denominator: number | null;
  window_days: number;
  reported_on: string;
  settles_on: string | null;
}

export interface AdLimitRecord {
  limit_id: string;
  scope_id: string;
  ad_id: string;
  max_spend_usd: number | null;
  remaining_capacity: number | null;
  effective_on: string;
  reported_on: string;
  reason: string;
}

export interface AbTestRecord {
  comparison_id: string;
  arm_id: string;
  delivery_id: string;
  assignment_method: string;
  changed_element: string;
  held_fixed: string;
  reported_on: string;
}

export interface VideoSegmentMetricRecord {
  segment_report_id: string;
  delivery_id: string;
  segment_start_ms: number;
  segment_end_ms: number;
  playbacks_at_start: number;
  playbacks_at_end: number;
  cta_clicks: number | null;
  reported_on: string;
}

export interface CaseEvidenceBundle {
  request: MarketingRequest;
  brief: CampaignBrief | null;
  scopes: CaseScopeRecord[];
  ads: AdRecord[];
  peer_ads: AdRecord[];
  deliveries: DeliveryRecord[];
  outcome_reports: OutcomeReportRecord[];
  secondary_reports: SecondaryReportRecord[];
  ad_limits: AdLimitRecord[];
  ab_tests: AbTestRecord[];
  video_segments: VideoSegmentMetricRecord[];
  sample_ground_truth?: OutputRow | null;
}

// Required output.csv JSON schemas
export interface AllocationEntry {
  ad_variant_id: string;
  scope: { scope_id: string };
  allocation_usd: number;
}

export interface PrimaryMetricEntry {
  name: string;
  value: number | null;
  unit: string;
  status: MetricStatus;
}

export interface SecondaryMetricEntry {
  name: string;
  value: number | null;
  unit: string;
  status: MetricStatus;
  operator: SecondaryOperator;
  limit: number;
  meets_limit: boolean | null;
  worst_case_value?: number | null;
}

export interface DecisionMetricEntry {
  ad_variant_id: string;
  scope: { scope_id: string };
  spend_usd?: number;
  qualifying_outcomes?: number | null;
  primary: PrimaryMetricEntry;
  secondary: SecondaryMetricEntry;
}

export interface CreativeRecommendationEntry {
  ad_variant_id: string | null;
  element: string;
  proposed_change: string;
  reference?: string | null;
}

export interface ComparisonEntry {
  status: 'analyzed' | 'proposed';
  comparison_id: string | null;
  arms: string[];
  varied: string[];
  held_fixed: string[];
  finding?: string;
  decision_rule?: string;
  estimated_cost_usd?: number | null;
  available_for_test_usd?: number | null;
  fits_budget?: boolean | null;
  fits_deadline?: boolean | null;
}

export interface EvidenceRefEntry {
  source_id: string;
  detail: string;
}

export interface OutputRow {
  case_id: string;
  allocations: AllocationEntry[];
  unallocated_budget_usd: number;
  decision_metrics: DecisionMetricEntry[];
  creative_recommendations: CreativeRecommendationEntry[];
  comparisons: ComparisonEntry[];
  evidence_refs: EvidenceRefEntry[];
  rationale: string;
}

export interface ToolTraceStep {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  duration_ms: number;
  timestamp: string;
}

export interface TokenUsageRecord {
  case_id: string;
  model: string;
  provider: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
  latency_ms: number;
  mode: 'gemini_agent' | 'gemini_hybrid';
  timestamp: string;
}

export interface AgentRunResult {
  case_id: string;
  output: OutputRow;
  traces: ToolTraceStep[];
  usage: TokenUsageRecord;
  evaluation?: CaseEvaluationVerdict;
  error?: string;
}

export interface CheckDetail {
  passed: boolean;
  score: number; // 0..100
  notes: string[];
}

export interface CaseEvaluationVerdict {
  case_id: string;
  overall: 'PASS' | 'WARN' | 'FAIL';
  overall_score: number;
  evidence: CheckDetail;
  reasoning: CheckDetail;
  decision: CheckDetail;
  sample_match?: {
    has_ground_truth: boolean;
    allocations_exact_match: boolean;
    unallocated_diff_usd: number;
    funded_ad_overlap_pct: number;
    notes: string[];
  };
}

export interface BatchJobState {
  job_id: string;
  status: 'idle' | 'running' | 'completed' | 'cancelled' | 'failed';
  dataset_split: 'sample' | 'scored';
  mode: 'gemini_agent' | 'gemini_hybrid';
  concurrency: number;
  total_cases: number;
  completed_cases: number;
  failed_cases: number;
  active_workers: number;
  peak_concurrency: number;
  lock_acquisitions: number;
  retries: number;
  dedup_skips: number;
  started_at: string | null;
  finished_at: string | null;
  elapsed_ms: number;
  active_case_ids: string[];
  recent_logs: Array<{
    timestamp: string;
    case_id: string;
    level: 'info' | 'warn' | 'error';
    message: string;
  }>;
}
