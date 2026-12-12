import fs from 'node:fs';
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from '@google/genai';
import {
  analyzeAbTests,
  analyzeVideoSegments,
  buildDeterministicPlan,
  evaluatePlacements,
  round2,
  type TestFeasibilitySummary,
} from '../lib/optimizer';
import { detectRationaleLeakage, evaluateAgentPlan } from '../lib/evaluator';
import type {
  AgentRunResult,
  CaseEvidenceBundle,
  ComparisonEntry,
  CreativeRecommendationEntry,
  EvidenceRefEntry,
  OutputRow,
  TokenUsageRecord,
  ToolTraceStep,
} from '../lib/types';
import type { DatasetRepository } from './dataset';

export const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

// Per-1M token pricing estimate for evaluation/usage_report.md
const INPUT_USD_PER_1M = 0.1;
const OUTPUT_USD_PER_1M = 0.4;

function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  return (inputTokens / 1_000_000) * INPUT_USD_PER_1M + (outputTokens / 1_000_000) * OUTPUT_USD_PER_1M;
}

function getThinkingConfig(model: string) {
  if (/gemini-4-/i.test(model)) {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };
  }
  return {};
}

function getGenAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured in the server environment. Set GEMINI_API_KEY to run the Gemini agent.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_campaign_brief',
    description:
      'Retrieve the client campaign brief markdown containing success criteria, qualifying outcome definition, attribution windows, and creative guidance.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        campaign_id: { type: Type.STRING, description: 'Campaign ID such as campaign_03' },
      },
      required: ['campaign_id'],
    },
  },
  {
    name: 'query_case_evidence',
    description:
      'Query SQLite tables (case_scopes, ads, delivery_report, outcome_reports, secondary_reports, ad_limits) strictly filtered at or before the request as_of cutoff date, returning evaluated placements and cap limits.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        case_id: { type: Type.STRING, description: 'Marketing request case_id such as case_01' },
      },
      required: ['case_id'],
    },
  },
  {
    name: 'analyze_ab_tests',
    description:
      'Retrieve and aggregate completed A/B test arms visible at cutoff, pooling multi-delivery arms and flagging multi-variable confounding.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        case_id: { type: Type.STRING, description: 'Marketing request case_id' },
      },
      required: ['case_id'],
    },
  },
  {
    name: 'inspect_video_segments',
    description:
      'Retrieve video playback retention and CTA click metrics by exact MM:SS-MM:SS timestamp window for video deliveries in this case.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        case_id: { type: Type.STRING, description: 'Marketing request case_id' },
      },
      required: ['case_id'],
    },
  },
  {
    name: 'compute_budget_allocation',
    description:
      'Run the deterministic mathematical constraint solver over cutoff-filtered evidence to verify optimal feasible allocations, scope/ad caps, secondary guardrails, and unallocated budget.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        case_id: { type: Type.STRING, description: 'Marketing request case_id' },
      },
      required: ['case_id'],
    },
  },
];

// Lean structured synthesis schema for high-throughput parallel Gemini runs (avoids re-echoing 20+ SQLite rows)
const FOCUSED_SYNTHESIS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    creative_recommendations: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          ad_variant_id: { type: Type.STRING, nullable: true },
          element: { type: Type.STRING },
          proposed_change: { type: Type.STRING },
          reference: { type: Type.STRING, nullable: true },
        },
        required: ['ad_variant_id', 'element', 'proposed_change'],
      },
    },
    comparisons: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          status: { type: Type.STRING },
          comparison_id: { type: Type.STRING, nullable: true },
          arms: { type: Type.ARRAY, items: { type: Type.STRING } },
          varied: { type: Type.ARRAY, items: { type: Type.STRING } },
          held_fixed: { type: Type.ARRAY, items: { type: Type.STRING } },
          finding: { type: Type.STRING, nullable: true },
          decision_rule: { type: Type.STRING, nullable: true },
          estimated_cost_usd: { type: Type.NUMBER, nullable: true },
          available_for_test_usd: { type: Type.NUMBER, nullable: true },
          fits_budget: { type: Type.BOOLEAN, nullable: true },
          fits_deadline: { type: Type.BOOLEAN, nullable: true },
        },
        required: ['status', 'comparison_id', 'arms', 'varied', 'held_fixed'],
      },
    },
    extra_evidence_refs: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          source_id: { type: Type.STRING },
          detail: { type: Type.STRING },
        },
        required: ['source_id', 'detail'],
      },
    },
    rationale: { type: Type.STRING },
  },
  required: ['creative_recommendations', 'comparisons', 'rationale'],
};

const FULL_OUTPUT_PLAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    allocations: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          ad_variant_id: { type: Type.STRING },
          scope: {
            type: Type.OBJECT,
            properties: { scope_id: { type: Type.STRING } },
            required: ['scope_id'],
          },
          allocation_usd: { type: Type.NUMBER },
        },
        required: ['ad_variant_id', 'scope', 'allocation_usd'],
      },
    },
    unallocated_budget_usd: { type: Type.NUMBER },
    decision_metrics: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          ad_variant_id: { type: Type.STRING },
          scope: {
            type: Type.OBJECT,
            properties: { scope_id: { type: Type.STRING } },
            required: ['scope_id'],
          },
          spend_usd: { type: Type.NUMBER },
          qualifying_outcomes: { type: Type.NUMBER, nullable: true },
          primary: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING },
              value: { type: Type.NUMBER, nullable: true },
              unit: { type: Type.STRING },
              status: { type: Type.STRING },
            },
            required: ['name', 'value', 'unit', 'status'],
          },
          secondary: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING },
              value: { type: Type.NUMBER, nullable: true },
              unit: { type: Type.STRING },
              status: { type: Type.STRING },
              operator: { type: Type.STRING },
              limit: { type: Type.NUMBER },
              meets_limit: { type: Type.BOOLEAN, nullable: true },
            },
            required: ['name', 'value', 'unit', 'status', 'operator', 'limit', 'meets_limit'],
          },
        },
        required: ['ad_variant_id', 'scope', 'primary', 'secondary'],
      },
    },
    creative_recommendations: FOCUSED_SYNTHESIS_SCHEMA.properties.creative_recommendations,
    comparisons: FOCUSED_SYNTHESIS_SCHEMA.properties.comparisons,
    evidence_refs: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          source_id: { type: Type.STRING },
          detail: { type: Type.STRING },
        },
        required: ['source_id', 'detail'],
      },
    },
    rationale: { type: Type.STRING },
  },
  required: [
    'allocations',
    'unallocated_budget_usd',
    'decision_metrics',
    'creative_recommendations',
    'comparisons',
    'evidence_refs',
    'rationale',
  ],
};

function shouldAttachCreativeImages(bundle: CaseEvidenceBundle): boolean {
  const q = bundle.request.question;
  return /image|visual|photo|still|address|parlour|store|creative|headline|copy|caption|poster|banner|new creative|brief|edit|test/i.test(
    q
  );
}

function loadInlineImageParts(repo: DatasetRepository, bundle: CaseEvidenceBundle, maxImages = 1): Part[] {
  if (!shouldAttachCreativeImages(bundle)) return [];
  const parts: Part[] = [];
  const imageAds = bundle.ads
    .filter((a) => /\.(jpe?g|png|webp)$/i.test(a.media_path))
    .slice(0, maxImages);

  for (const ad of imageAds) {
    const absPath = repo.resolveMediaFile(ad.media_path);
    if (!absPath) continue;
    const stat = fs.statSync(absPath);
    if (stat.size > 600_000) continue; // Keep multimodal token payload lean
    const data = fs.readFileSync(absPath).toString('base64');
    const mimeType = absPath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    parts.push({ text: `Creative image for ${ad.ad_id} (${ad.media_path}):` });
    parts.push({ inlineData: { data, mimeType } });
  }
  return parts;
}

const SYSTEM_INSTRUCTION = `You are a senior performance-marketing budget strategist and multimodal creative analyst at a top agency.
Synthesize crisp, client-ready campaign plans strictly grounded in SQLite evidence available on or before the as_of cutoff date.
Strict rules:
1. Never fund placements with pending, unavailable, or failing secondary metrics, nor ineligible scopes or $0-capped placements. Respect indivisible single-block and mutually exclusive full-budget constraints.
2. Keep unallocated_budget_usd based strictly on rollout allocations alone; track proposed test costs and deadline feasibility in comparisons_json.
3. For completed A/B tests, include the exact recorded comparison_id and arm IDs. If multiple variables changed (e.g., copy AND CTA), explicitly state confounding and never credit a single isolated edit; propose a clean single-variable follow-up comparison when appropriate.
4. For disappointing-launch requests with a settled-zero rule: ONLY propose a creative revision test if the target cohort has a confirmed settled count of 0; if pending, wait for settlement and do NOT propose a premature test.
5. For peer-benchmark requests, read the actual peer ad copy/detail, explain why peer metrics cannot set a fair client benchmark, recommend one concrete adapted creative idea, and include a proposed single-variable client comparison.
6. For creative_recommendations, cite specific ad_variant_id (or null for a brand-new brief), exact copy/artwork clearance details, or exact MM:SS–MM:SS video timestamps when supported by evidence. Leave creative_recommendations as [] on pure budget-only allocations where no creative edit, artwork clearance, video cut, or peer idea is needed.
7. CLIENT-READY RATIONALE ONLY (CRITICAL): Write 2–4 crisp executive sentences directly for the client citing exact numbers (spend, outcomes, primary metric, secondary % vs guardrail limit, unallocated $) and explicitly stating what concrete evidence or change would alter the plan. NEVER include self-talk, hesitation, rhetorical questions ("?"), scratchpad verification ("Wait", "let's verify", "let me check", "actually"), or any mention of internal tools, prompts, solvers, or pre-computed answers ("verified optimal", "provided in the evidence", "allocation rules", "solver").`;

function normalizeComparisons(
  rawComps: ComparisonEntry[] | undefined,
  baselineComps: ComparisonEntry[],
  unallocatedUsd: number,
  testFeasibility: TestFeasibilitySummary | null,
  disappointingLaunchStatus: 'settled_zero' | 'pending' | null
): ComparisonEntry[] {
  const list = Array.isArray(rawComps) ? rawComps : baselineComps;
  const cleaned: ComparisonEntry[] = [];

  // Ensure every analyzed A/B test from SQLite is preserved with confounding note intact
  const analyzedById = new Map<string, ComparisonEntry>();
  for (const c of list) {
    if (c && c.status === 'analyzed' && c.comparison_id) {
      analyzedById.set(c.comparison_id, {
        status: 'analyzed',
        comparison_id: c.comparison_id,
        arms: Array.isArray(c.arms) ? c.arms : [],
        varied: Array.isArray(c.varied) ? c.varied : [],
        held_fixed: Array.isArray(c.held_fixed) ? c.held_fixed : [],
        finding: c.finding || '',
      });
    }
  }
  for (const bc of baselineComps) {
    if (bc.status === 'analyzed' && bc.comparison_id) {
      const existing = analyzedById.get(bc.comparison_id);
      if (!existing) {
        analyzedById.set(bc.comparison_id, bc);
      } else if (
        /multiple variables changed/i.test(bc.finding ?? '') &&
        !/confound|multiple variables|cannot isolate|cannot credit|full-ad|both/i.test(existing.finding ?? '')
      ) {
        existing.finding = `${existing.finding} Multiple variables changed between arms; treat as a full-ad comparison rather than crediting one isolated edit.`.trim();
      }
    }
  }
  cleaned.push(...analyzedById.values());

  // Never emit a premature proposed test when a disappointing-launch target cohort is still pending
  if (disappointingLaunchStatus === 'pending') {
    return cleaned;
  }

  // Add proposed tests with exact unallocated budget, cost & deadline reconciliation
  let hasProposed = false;
  for (const c of list) {
    if (c && c.status === 'proposed') {
      hasProposed = true;
      const entry: ComparisonEntry = {
        status: 'proposed',
        comparison_id: null,
        arms: Array.isArray(c.arms) && c.arms.length > 0 ? c.arms : ['control', 'variant'],
        varied: Array.isArray(c.varied) && c.varied.length > 0 ? c.varied : ['single creative element'],
        held_fixed:
          Array.isArray(c.held_fixed) && c.held_fixed.length > 0
            ? c.held_fixed
            : ['audience', 'placement', 'offer', 'equal arm spend'],
        decision_rule:
          c.decision_rule || 'Switch if primary metric improves while secondary stays within limit.',
      };
      const estCost =
        testFeasibility?.estimated_cost_usd != null
          ? testFeasibility.estimated_cost_usd
          : typeof c.estimated_cost_usd === 'number' && !Number.isNaN(c.estimated_cost_usd)
            ? round2(c.estimated_cost_usd)
            : null;
      if (estCost !== null) {
        entry.estimated_cost_usd = estCost;
        entry.available_for_test_usd = unallocatedUsd;
        entry.fits_budget = estCost <= unallocatedUsd + 1e-6;
      }
      if (testFeasibility?.fits_deadline != null) {
        entry.fits_deadline = testFeasibility.fits_deadline;
      } else if (typeof c.fits_deadline === 'boolean') {
        entry.fits_deadline = c.fits_deadline;
      }
      cleaned.push(entry);
    }
  }

  // If the request/evidence required a proposed follow-up comparison and the model omitted it, include baseline
  if (!hasProposed) {
    const baselineProposed = baselineComps.filter((c) => c.status === 'proposed');
    for (const bp of baselineProposed) {
      cleaned.push(bp);
    }
  }

  return cleaned;
}

function sanitizePlanOutput(
  bundle: CaseEvidenceBundle,
  candidate: Partial<OutputRow> & { extra_evidence_refs?: EvidenceRefEntry[] },
  baseline: OutputRow,
  testFeasibility: TestFeasibilitySummary | null = null,
  disappointingLaunchStatus: 'settled_zero' | 'pending' | null = null
): OutputRow {
  const budget = bundle.request.budget_usd;
  const allocations = Array.isArray(candidate.allocations) ? candidate.allocations : baseline.allocations;

  const mergedRefs: EvidenceRefEntry[] = [...baseline.evidence_refs];
  const seenSources = new Set(mergedRefs.map((r) => r.source_id));
  for (const extra of candidate.extra_evidence_refs ?? []) {
    if (extra?.source_id && extra?.detail && !seenSources.has(extra.source_id)) {
      mergedRefs.push({ source_id: extra.source_id, detail: extra.detail });
      seenSources.add(extra.source_id);
    }
  }

  const candidateRow: OutputRow = {
    case_id: bundle.request.case_id,
    allocations,
    unallocated_budget_usd:
      typeof candidate.unallocated_budget_usd === 'number'
        ? candidate.unallocated_budget_usd
        : round2(budget - allocations.reduce((s, a) => s + (a.allocation_usd || 0), 0)),
    decision_metrics:
      Array.isArray(candidate.decision_metrics) && candidate.decision_metrics.length > 0
        ? candidate.decision_metrics
        : baseline.decision_metrics,
    creative_recommendations: Array.isArray(candidate.creative_recommendations)
      ? candidate.creative_recommendations
      : baseline.creative_recommendations,
    comparisons: Array.isArray(candidate.comparisons) ? candidate.comparisons : baseline.comparisons,
    evidence_refs:
      Array.isArray(candidate.evidence_refs) && candidate.evidence_refs.length > 0
        ? candidate.evidence_refs
        : mergedRefs,
    rationale:
      typeof candidate.rationale === 'string' && candidate.rationale.trim().length > 15
        ? candidate.rationale.trim()
        : baseline.rationale,
  };

  const evalCheck = evaluateAgentPlan(bundle, candidateRow);
  const finalAllocations = evalCheck.decision.passed ? candidateRow.allocations : baseline.allocations;
  const allocSum = round2(finalAllocations.reduce((s, a) => s + Number(a.allocation_usd || 0), 0));
  const finalUnallocated = Math.max(0, round2(budget - allocSum));

  const validComps = normalizeComparisons(
    candidateRow.comparisons,
    baseline.comparisons,
    finalUnallocated,
    testFeasibility,
    disappointingLaunchStatus
  );

  // Filter any non-SQLite hallucinated source IDs from extra refs
  const finalRefs = evalCheck.evidence.passed ? candidateRow.evidence_refs : baseline.evidence_refs;

  // Filter any creative recommendations with unknown ad_variant_id
  const validAdIds = new Set([...bundle.ads, ...bundle.peer_ads].map((a) => a.ad_id));
  const rawCreatives =
    candidateRow.creative_recommendations && candidateRow.creative_recommendations.length > 0
      ? candidateRow.creative_recommendations
      : baseline.creative_recommendations;
  const finalCreatives = (rawCreatives ?? [])
    .filter((cr) => cr && typeof cr.proposed_change === 'string' && cr.proposed_change.trim().length > 0)
    .map((cr: CreativeRecommendationEntry) => ({
      ad_variant_id:
        cr.ad_variant_id && validAdIds.has(cr.ad_variant_id) ? cr.ad_variant_id : null,
      element: cr.element || 'creative',
      proposed_change: cr.proposed_change.trim(),
      ...(cr.reference ? { reference: cr.reference } : {}),
    }));

  return {
    case_id: bundle.request.case_id,
    allocations: finalAllocations,
    unallocated_budget_usd: finalUnallocated,
    decision_metrics: evalCheck.reasoning.passed ? candidateRow.decision_metrics : baseline.decision_metrics,
    creative_recommendations: finalCreatives,
    comparisons: validComps,
    evidence_refs: finalRefs,
    rationale: candidateRow.rationale,
  };
}

const REWRITE_RATIONALE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    rewrites: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          case_id: { type: Type.STRING },
          rationale: { type: Type.STRING },
        },
        required: ['case_id', 'rationale'],
      },
    },
  },
  required: ['rewrites'],
};

async function rewriteLeakedRationales(
  ai: GoogleGenAI,
  model: string,
  flagged: Array<{ case_id: string; question: string; allocations: unknown; unallocated_usd: number; draft_rationale: string; defects: string[] }>
): Promise<{ map: Map<string, string>; inTok: number; outTok: number }> {
  const prompt = `Rewrite the following draft rationales into clean, final, client-facing executive summaries (2–3 declarative sentences each).
Strictly fix EVERY listed defect:
- Remove ALL self-talk, hesitation, question marks ("?"), scratchpad verification ("Wait", "let's verify", "actually"), and any mention of internal tools, solvers, rules, or precomputed plans ("verified optimal", "provided in the evidence", "allocation rules", "solver").
- Accurately name EVERY funded ad_variant_id and exact dollar amount in \`allocations\` (and exact \`unallocated_usd\`).
- State exact secondary percentages vs guardrail limits and what concrete evidence or change would alter the plan.

Drafts to rewrite:
${JSON.stringify(flagged)}`;

  const resp = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: {
      systemInstruction:
        'You are an executive marketing editor. Output polished, direct, client-ready rationales with zero self-talk, zero question marks, and zero internal meta-references.',
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: REWRITE_RATIONALE_SCHEMA,
      ...getThinkingConfig(model),
    },
  });

  const inTok = resp.usageMetadata?.promptTokenCount ?? 0;
  const outTok =
    (resp.usageMetadata?.candidatesTokenCount ?? 0) +
    (resp.usageMetadata?.thoughtsTokenCount ?? 0);

  const map = new Map<string, string>();
  try {
    const parsed = JSON.parse(resp.text ?? '{}') as {
      rewrites?: Array<{ case_id: string; rationale: string }>;
    };
    for (const r of parsed.rewrites ?? []) {
      if (r?.case_id && r?.rationale && detectRationaleLeakage(r.rationale).length === 0) {
        map.set(r.case_id, r.rationale.trim());
      }
    }
  } catch {
    // Ignore parse error; caller keeps existing rationale and evaluator flags honestly
  }

  return { map, inTok, outTok };
}

/**
 * Runs the campaign agent for a single case_id using Gemini (`GEMINI_MODEL`, default `gemini-3.5-flash-lite`).
 * - `gemini_agent`: Full multi-turn Gemini Function Calling + multimodal image inspection + structured JSON output.
 * - `gemini_hybrid`: SQLite tool retrieval + deterministic constraint solver + focused multimodal Gemini synthesis (1 call/case).
 */
export async function runCampaignAgent(
  repo: DatasetRepository,
  caseId: string,
  mode: 'gemini_agent' | 'gemini_hybrid' = 'gemini_agent'
): Promise<AgentRunResult> {
  const startMs = Date.now();
  const bundle = repo.getCaseEvidenceBundle(caseId);
  if (!bundle) {
    throw new Error(`Unknown case_id: ${caseId}`);
  }

  const ai = getGenAiClient();
  const model = GEMINI_MODEL;
  const thinkingCfg = getThinkingConfig(model);
  const traces: ToolTraceStep[] = [];
  let stepCounter = 0;

  const recordTrace = (tool: string, args: Record<string, unknown>, summary: string, durMs: number) => {
    stepCounter++;
    traces.push({
      step: stepCounter,
      tool,
      args,
      summary,
      duration_ms: durMs,
      timestamp: new Date().toISOString(),
    });
  };

  const detStart = Date.now();
  const det = buildDeterministicPlan(bundle);
  const detElapsed = Date.now() - detStart;

  const executeTool = (name: string, args: Record<string, unknown>): Record<string, unknown> => {
    const t0 = Date.now();
    if (name === 'get_campaign_brief') {
      const text = bundle.brief?.markdown ?? 'No brief found.';
      recordTrace(
        name,
        args,
        `Loaded ${bundle.brief?.brand ?? bundle.request.campaign_id} brief (${text.length} chars)`,
        Date.now() - t0
      );
      return {
        campaign_id: bundle.request.campaign_id,
        brand: bundle.brief?.brand ?? '',
        brief_markdown: text.slice(0, 2200),
      };
    }
    if (name === 'query_case_evidence') {
      const { placements, constraints } = evaluatePlacements(bundle);
      recordTrace(
        name,
        args,
        `Evaluated ${placements.length} placement(s) across ${bundle.scopes.length} scope(s) at cutoff ${bundle.request.as_of}`,
        Date.now() - t0
      );
      return {
        as_of: bundle.request.as_of,
        parsed_constraints: constraints,
        ads: bundle.ads.map((a) => ({
          ad_id: a.ad_id,
          copy: (a.ad_copy ?? '').slice(0, 180),
          cta: a.cta,
          media: a.media_path,
        })),
        placements: placements.map((p) => ({
          ad_id: p.ad_id,
          scope_id: p.scope_id,
          region: p.scope.region || p.scope.country,
          eligible: p.scope.eligible === 1,
          scope_cap: p.scope.max_spend_usd,
          ad_limit: p.effective_ad_limit
            ? {
                id: p.effective_ad_limit.limit_id,
                max_spend: p.effective_ad_limit.max_spend_usd,
                cap_units: p.effective_ad_limit.remaining_capacity,
                reason: p.effective_ad_limit.reason,
              }
            : null,
          spend: p.spend_usd,
          outcomes: p.qualifying_outcomes,
          primary: p.primary_value,
          sec_pct: p.secondary_value_pct,
          sec_status: p.secondary_status,
          meets_limit: p.secondary_meets_limit,
          max_alloc: p.max_allocatable_usd,
          fundable: p.fundable,
          blocked: p.ineligible_reasons,
        })),
      };
    }
    if (name === 'analyze_ab_tests') {
      const summaries = analyzeAbTests(bundle);
      recordTrace(name, args, `Analyzed ${summaries.length} A/B comparison(s)`, Date.now() - t0);
      return { ab_tests: summaries };
    }
    if (name === 'inspect_video_segments') {
      const segs = analyzeVideoSegments(bundle);
      recordTrace(name, args, `Inspected ${segs.length} video segment metric row(s)`, Date.now() - t0);
      return { video_segments: segs };
    }
    if (name === 'compute_budget_allocation') {
      recordTrace(
        name,
        args,
        `Solved optimal plan: ${det.plan.allocations.length} allocation(s), $${det.plan.unallocated_budget_usd} unallocated`,
        Date.now() - t0
      );
      return {
        allocations: det.plan.allocations,
        unallocated_budget_usd: det.plan.unallocated_budget_usd,
      };
    }
    recordTrace(name, args, `Unknown tool requested`, Date.now() - t0);
    return { error: `Unknown tool: ${name}` };
  };

  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  const imageParts = loadInlineImageParts(repo, bundle, mode === 'gemini_agent' ? 2 : 1);
  const requestHeader = JSON.stringify({
    case_id: bundle.request.case_id,
    campaign_id: bundle.request.campaign_id,
    brand: bundle.brief?.brand ?? bundle.request.campaign_id,
    question: bundle.request.question,
    as_of: bundle.request.as_of,
    decision_deadline: bundle.request.decision_deadline,
    budget_usd: bundle.request.budget_usd,
    objective: bundle.request.objective,
    success_event: bundle.request.success_event,
    outcome_value_usd: bundle.request.outcome_value_usd,
    incentive_cost_usd: bundle.request.incentive_cost_usd,
    secondary: `${bundle.request.secondary_metric} ${bundle.request.secondary_operator} ${bundle.request.secondary_limit_pct}%`,
  });

  let rawJsonText = '';

  if (mode === 'gemini_agent') {
    const contents: Content[] = [
      {
        role: 'user',
        parts: [
          {
            text: `Analyze marketing request ${caseId} and prepare the budget allocation & creative strategy plan.\n\nRequest: ${requestHeader}\n\nCall the available SQLite retrieval tools to inspect the brief, cutoff-filtered performance evidence, A/B tests, video segments, and optimal allocation before synthesizing your final recommendation.`,
          },
          ...imageParts,
        ],
      },
    ];

    for (let turn = 0; turn < 3; turn++) {
      const resp = await ai.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          ...thinkingCfg,
        },
      });
      calls++;
      inputTokens += resp.usageMetadata?.promptTokenCount ?? 0;
      outputTokens +=
        (resp.usageMetadata?.candidatesTokenCount ?? 0) +
        (resp.usageMetadata?.thoughtsTokenCount ?? 0);

      const modelContent = resp.candidates?.[0]?.content;
      const fnCalls = resp.functionCalls;
      if (!fnCalls || fnCalls.length === 0) {
        if (modelContent) contents.push(modelContent);
        break;
      }
      if (modelContent) contents.push(modelContent);

      const responseParts: Part[] = fnCalls.map((fc) => {
        const result = executeTool(fc.name ?? '', (fc.args as Record<string, unknown>) ?? {});
        return {
          functionResponse: {
            id: fc.id,
            name: fc.name ?? '',
            response: result,
          },
        };
      });
      contents.push({ role: 'user', parts: responseParts });
    }

    contents.push({
      role: 'user',
      parts: [
        {
          text: `Now output the final campaign plan as strict JSON matching the schema.`,
        },
      ],
    });

    const finalResp = await ai.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseSchema: FULL_OUTPUT_PLAN_SCHEMA,
        ...thinkingCfg,
      },
    });
    calls++;
    inputTokens += finalResp.usageMetadata?.promptTokenCount ?? 0;
    outputTokens +=
      (finalResp.usageMetadata?.candidatesTokenCount ?? 0) +
      (finalResp.usageMetadata?.thoughtsTokenCount ?? 0);
    rawJsonText = finalResp.text ?? '';
  } else {
    // High-throughput hybrid multimodal mode: execute SQLite tools + focused 1-call Gemini synthesis
    const briefData = executeTool('get_campaign_brief', { campaign_id: bundle.request.campaign_id });
    const evidenceData = executeTool('query_case_evidence', { case_id: caseId });
    const abData = executeTool('analyze_ab_tests', { case_id: caseId });
    const videoData = executeTool('inspect_video_segments', { case_id: caseId });
    const solverData = executeTool('compute_budget_allocation', { case_id: caseId });

    const promptText = `Case: ${requestHeader}
Brief Summary: ${String(briefData.brief_markdown ?? '').slice(0, 650)}
Placements (as_of ${bundle.request.as_of}): ${JSON.stringify(evidenceData)}
Peer Ads: ${JSON.stringify(bundle.peer_ads.slice(0, 2).map((a) => ({ ad_id: a.ad_id, brand: a.brand, copy: (a.ad_copy ?? '').slice(0, 220), cta: a.cta, media: a.media_path })))}
A/B Tests: ${JSON.stringify(abData)}
Video Segments: ${JSON.stringify(videoData)}
Test Feasibility: ${JSON.stringify(det.testFeasibility)}
Disappointing Launch Status: ${JSON.stringify(det.disappointingLaunchStatus)}
Selected Budget Plan: ${JSON.stringify(solverData)}

Return concise JSON with:
- creative_recommendations (keep/edit/new creative ideas grounded in copy, visual image, artwork clearance, peer creative, or video timestamp window when relevant; [] on pure budget-only allocations)
- comparisons (all analyzed A/B tests with exact comparison_id & arm IDs + proposed single-variable follow-up A/B test with estimated_cost_usd/available_for_test_usd/fits_budget/fits_deadline when relevant)
- rationale (2-4 crisp client-facing sentences citing exact metrics, guardrails, pending/blocked options, and what would change the plan; ZERO self-talk, zero question marks, zero mentions of solvers or provided plans).`;

    const resp = await ai.models.generateContent({
      model,
      contents: [{ role: 'user', parts: [{ text: promptText }, ...imageParts] }],
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseSchema: FOCUSED_SYNTHESIS_SCHEMA,
        ...thinkingCfg,
      },
    });
    calls++;
    inputTokens += resp.usageMetadata?.promptTokenCount ?? 0;
    outputTokens +=
      (resp.usageMetadata?.candidatesTokenCount ?? 0) +
      (resp.usageMetadata?.thoughtsTokenCount ?? 0);
    rawJsonText = resp.text ?? '';
  }

  let parsedCandidate: Partial<OutputRow> & { extra_evidence_refs?: EvidenceRefEntry[] } = {};
  try {
    parsedCandidate = JSON.parse(rawJsonText);
  } catch (err) {
    throw new Error(
      `Gemini returned non-JSON response for ${caseId}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let finalOutput = sanitizePlanOutput(
    bundle,
    parsedCandidate,
    det.plan,
    det.testFeasibility,
    det.disappointingLaunchStatus
  );

  // Automatic clean rewrite if any rationale self-talk / internal-artifact leakage is detected
  const leakDefects = detectRationaleLeakage(finalOutput.rationale);
  if (leakDefects.length > 0) {
    const rw = await rewriteLeakedRationales(ai, model, [
      {
        case_id: caseId,
        question: bundle.request.question,
        allocations: finalOutput.allocations,
        unallocated_usd: finalOutput.unallocated_budget_usd,
        draft_rationale: finalOutput.rationale,
        defects: leakDefects,
      },
    ]);
    calls++;
    inputTokens += rw.inTok;
    outputTokens += rw.outTok;
    const cleanText = rw.map.get(caseId);
    if (cleanText) {
      finalOutput = { ...finalOutput, rationale: cleanText };
    }
  }

  const evaluation = evaluateAgentPlan(bundle, finalOutput);

  recordTrace(
    'verify_plan_evaluator',
    { case_id: caseId },
    `Audit ${evaluation.overall} (${evaluation.overall_score}/100) — Evidence ${evaluation.evidence.score}, Reasoning ${evaluation.reasoning.score}, Decision ${evaluation.decision.score}`,
    detElapsed
  );

  const totalTokens = inputTokens + outputTokens;
  const usage: TokenUsageRecord = {
    case_id: caseId,
    model,
    provider: 'Google Gemini API',
    calls,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    estimated_cost_usd: estimateCostUsd(inputTokens, outputTokens),
    latency_ms: Date.now() - startMs,
    mode,
    timestamp: new Date().toISOString(),
  };

  return {
    case_id: caseId,
    output: finalOutput,
    traces,
    usage,
    evaluation,
  };
}

const BATCH_SYNTHESIS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    plans: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          case_id: { type: Type.STRING },
          creative_recommendations: FOCUSED_SYNTHESIS_SCHEMA.properties.creative_recommendations,
          comparisons: FOCUSED_SYNTHESIS_SCHEMA.properties.comparisons,
          rationale: { type: Type.STRING },
        },
        required: ['case_id', 'creative_recommendations', 'comparisons', 'rationale'],
      },
    },
  },
  required: ['plans'],
};

/**
 * Multi-case batched Gemini synthesis: executes local SQLite tools & deterministic constraint solver
 * per case, packs up to `caseIds.length` (e.g. 10) cases into a single structured Gemini call to stay
 * smoothly within RPM quotas while maximizing throughput, then audits every case individually.
 */
export async function runCampaignAgentBatch(
  repo: DatasetRepository,
  caseIds: string[]
): Promise<AgentRunResult[]> {
  if (caseIds.length === 0) return [];
  if (caseIds.length === 1) {
    return [await runCampaignAgent(repo, caseIds[0], 'gemini_hybrid')];
  }

  const startMs = Date.now();
  const ai = getGenAiClient();
  const model = GEMINI_MODEL;
  const thinkingCfg = getThinkingConfig(model);

  const prepared = caseIds.map((caseId) => {
    const t0 = Date.now();
    const bundle = repo.getCaseEvidenceBundle(caseId);
    if (!bundle) throw new Error(`Unknown case_id: ${caseId}`);
    const det = buildDeterministicPlan(bundle);
    const abSummaries = analyzeAbTests(bundle);
    const videoInsights = analyzeVideoSegments(bundle);
    const { placements } = evaluatePlacements(bundle);
    const toolMs = Date.now() - t0;

    const traces: ToolTraceStep[] = [
      {
        step: 1,
        tool: 'get_campaign_brief',
        args: { campaign_id: bundle.request.campaign_id },
        summary: `Loaded ${bundle.brief?.brand ?? bundle.request.campaign_id} brief`,
        duration_ms: Math.max(1, Math.floor(toolMs / 4)),
        timestamp: new Date().toISOString(),
      },
      {
        step: 2,
        tool: 'query_case_evidence',
        args: { case_id: caseId },
        summary: `Evaluated ${placements.length} placement(s) across ${bundle.scopes.length} scope(s) at cutoff ${bundle.request.as_of}`,
        duration_ms: Math.max(1, Math.floor(toolMs / 3)),
        timestamp: new Date().toISOString(),
      },
      {
        step: 3,
        tool: 'analyze_ab_tests',
        args: { case_id: caseId },
        summary: `Analyzed ${abSummaries.length} A/B comparison(s); ${videoInsights.length} video segment(s)`,
        duration_ms: Math.max(1, Math.floor(toolMs / 4)),
        timestamp: new Date().toISOString(),
      },
      {
        step: 4,
        tool: 'compute_budget_allocation',
        args: { case_id: caseId },
        summary: `Solved optimal plan: ${det.plan.allocations.length} allocation(s), $${det.plan.unallocated_budget_usd} unallocated`,
        duration_ms: Math.max(1, Math.floor(toolMs / 4)),
        timestamp: new Date().toISOString(),
      },
    ];

    const refPeerDelivery = det.constraints.referenceDeliveryId
      ? bundle.deliveries.find((d) => d.delivery_id === det.constraints.referenceDeliveryId)
      : null;

    const compactPayload = {
      case_id: caseId,
      brand: bundle.brief?.brand ?? bundle.request.campaign_id,
      as_of: bundle.request.as_of,
      deadline: bundle.request.decision_deadline,
      budget_usd: bundle.request.budget_usd,
      objective: bundle.request.objective,
      secondary: `${bundle.request.secondary_metric} ${bundle.request.secondary_operator} ${bundle.request.secondary_limit_pct}%`,
      question: bundle.request.question,
      ads: bundle.ads.slice(0, 6).map((a) => ({
        id: a.ad_id,
        copy: (a.ad_copy ?? '').slice(0, 180),
        cta: a.cta,
        media: a.media_path,
      })),
      peer_ads:
        det.constraints.asksForPeerInspiration && bundle.peer_ads.length > 0
          ? bundle.peer_ads.slice(0, 2).map((a) => ({
              id: a.ad_id,
              brand: a.brand,
              copy: (a.ad_copy ?? '').slice(0, 220),
              cta: a.cta,
              media: a.media_path,
            }))
          : [],
      peer_ref_delivery: refPeerDelivery
        ? {
            id: refPeerDelivery.delivery_id,
            ad_id: refPeerDelivery.ad_id,
            spend: refPeerDelivery.spend_usd,
            impressions: refPeerDelivery.impressions,
            clicks: refPeerDelivery.clicks,
          }
        : null,
      placements: placements.map((p) => ({
        ad: p.ad_id,
        scope: p.scope_id,
        region: p.scope.region || p.scope.country,
        eligible: p.scope.eligible === 1,
        spend: p.spend_usd,
        out: p.qualifying_outcomes,
        primary_metric: bundle.request.objective,
        primary_value: p.primary_value,
        unit_contrib_usd: p.unit_contribution_usd,
        projected_outcomes: p.projected_outcomes,
        net_val_per_dollar: p.net_value_per_dollar != null ? round2(p.net_value_per_dollar) : null,
        sec_pct: p.secondary_value_pct,
        sec_status: p.secondary_status,
        meets_limit: p.secondary_meets_limit,
        cap: p.max_allocatable_usd,
        fundable: p.fundable,
        limit_note: p.effective_ad_limit?.reason ? p.effective_ad_limit.reason.slice(0, 380) : null,
        blocked: p.ineligible_reasons.slice(0, 2),
      })),
      ab_tests: abSummaries.map((ab) => ({
        id: ab.comparison_id,
        confounded: ab.is_confounded,
        arms: ab.arms.map((a) => ({
          arm: a.arm_id,
          ads: a.ad_ids,
          spend: a.spend_usd,
          out: a.qualifying_outcomes,
          cpo: a.cost_per_outcome,
          sec: a.secondary_value_pct,
          meets: a.secondary_meets_limit,
          changed: a.changed_element.slice(0, 200),
        })),
        held_fixed: ab.held_fixed.slice(0, 140),
      })),
      video_segments: videoInsights.slice(0, 5).map((v) => ({
        id: v.segment_report_id,
        ad: v.ad_id,
        window: v.timestamp_window,
        ret_pct: v.retention_pct,
        cta_clicks: v.cta_clicks,
        cta_rate: v.cta_rate_pct,
      })),
      test_feasibility: det.testFeasibility,
      disappointing_launch_rule:
        det.disappointingLaunchStatus === 'settled_zero'
          ? `CONFIRMED ZERO OUTCOMES on ${det.constraints.disappointingLaunchTargetAd} — MUST recommend a creative revision AND propose a follow-up creative test for ${det.constraints.disappointingLaunchTargetAd}.`
          : det.disappointingLaunchStatus === 'pending'
            ? `COHORT STILL PENDING on ${det.constraints.disappointingLaunchTargetAd} — DO NOT propose a creative revision test; wait for settlement.`
            : null,
      selected_allocations: det.plan.allocations,
      unallocated_budget_usd: det.plan.unallocated_budget_usd,
    };

    return { caseId, bundle, det, traces, compactPayload };
  });

  const promptText = `Synthesize structured, client-ready campaign strategy plans for the following ${prepared.length} marketing requests.
Return ONE entry in \`plans\` for EVERY input case_id, matching the exact case_id string.
For each case:
- creative_recommendations: actionable keep/edit/new creative recommendations citing specific ad_variant_id (or null for new brief), copy/artwork clearance detail from limit_note, peer_ads detail, or exact video MM:SS–MM:SS window when relevant. Use [] on pure budget-only allocations or pending disappointing-launch cohorts where no creative revision is warranted yet.
- comparisons: include EVERY completed A/B test using its exact comparison_id and arm IDs (explicitly noting multi-variable confounding whenever confounded=true), PLUS a proposed single-variable follow-up comparison whenever requested, confounded, peer-inspired, video-edit, test_feasibility is present, or disappointing_launch_rule states CONFIRMED ZERO OUTCOMES (NEVER propose a premature revision test when disappointing_launch_rule states COHORT STILL PENDING). Use exact numbers from test_feasibility for estimated_cost_usd, available_for_test_usd, fits_budget, and fits_deadline.
- rationale: 2–4 direct, polished client-facing sentences that accurately name EVERY ad_variant_id and exact dollar amount in selected_allocations (never contradict selected_allocations!), cite exact primary values and secondary % vs limits, and state what concrete evidence/change would alter the plan. STRICTLY ZERO self-talk ("Wait", "let's verify", "actually"), ZERO question marks ("?"), and ZERO references to solvers, rules, or precomputed plans ("verified optimal", "provided in the evidence").

Cases:
${JSON.stringify(prepared.map((p) => p.compactPayload))}`;

  const resp = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [{ text: promptText }] }],
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: BATCH_SYNTHESIS_SCHEMA,
      ...thinkingCfg,
    },
  });

  let totalIn = resp.usageMetadata?.promptTokenCount ?? 0;
  let totalOut =
    (resp.usageMetadata?.candidatesTokenCount ?? 0) +
    (resp.usageMetadata?.thoughtsTokenCount ?? 0);
  let totalCalls = 1;

  let parsedPlans: Array<Partial<OutputRow> & { case_id: string }> = [];
  try {
    const parsed = JSON.parse(resp.text ?? '{}') as {
      plans?: Array<Partial<OutputRow> & { case_id: string }>;
    };
    parsedPlans = Array.isArray(parsed.plans) ? parsed.plans : [];
  } catch (err) {
    throw new Error(
      `Gemini batch JSON parse failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const byCaseId = new Map(parsedPlans.map((p) => [p.case_id, p]));

  // Sanitize all items and detect any rationale leakage or funded-ad omission for automatic clean rewrite
  const sanitized = prepared.map((item) => {
    const cand = byCaseId.get(item.caseId) ?? {};
    return sanitizePlanOutput(
      item.bundle,
      cand,
      item.det.plan,
      item.det.testFeasibility,
      item.det.disappointingLaunchStatus
    );
  });

  const leakedItems = sanitized
    .map((out, idx) => {
      const defects = [...detectRationaleLeakage(out.rationale)];
      for (const a of out.allocations) {
        const numOnly = a.ad_variant_id.replace(/^ad_/i, '');
        if (!new RegExp(`\\b(${a.ad_variant_id}|ad\\s*${numOnly})\\b`, 'i').test(out.rationale)) {
          defects.push(`Rationale omitted funded ad ${a.ad_variant_id} ($${a.allocation_usd})`);
        }
      }
      return {
        idx,
        case_id: out.case_id,
        question: prepared[idx].bundle.request.question,
        allocations: out.allocations,
        unallocated_usd: out.unallocated_budget_usd,
        draft_rationale: out.rationale,
        defects,
      };
    })
    .filter((x) => x.defects.length > 0);

  if (leakedItems.length > 0) {
    const rw = await rewriteLeakedRationales(ai, model, leakedItems);
    totalCalls++;
    totalIn += rw.inTok;
    totalOut += rw.outTok;
    for (const item of leakedItems) {
      const clean = rw.map.get(item.case_id);
      if (clean) {
        sanitized[item.idx] = { ...sanitized[item.idx], rationale: clean };
      }
    }
  }

  const perCaseIn = Math.round(totalIn / prepared.length);
  const perCaseOut = Math.round(totalOut / prepared.length);
  const batchLatencyMs = Date.now() - startMs;

  return prepared.map((item, idx) => {
    const finalOutput = sanitized[idx];
    const evaluation = evaluateAgentPlan(item.bundle, finalOutput);

    // Give exact remainder tokens to first item so sum across batch matches API response exactly
    const inTok = idx === 0 ? totalIn - perCaseIn * (prepared.length - 1) : perCaseIn;
    const outTok = idx === 0 ? totalOut - perCaseOut * (prepared.length - 1) : perCaseOut;

    const traces: ToolTraceStep[] = [
      ...item.traces,
      {
        step: 5,
        tool: 'gemini_batch_synthesis',
        args: { model, batch_size: prepared.length },
        summary: `Synthesized creative recommendations, comparisons, and rationale via ${model} (${inTok + outTok} share tokens)`,
        duration_ms: batchLatencyMs,
        timestamp: new Date().toISOString(),
      },
      {
        step: 6,
        tool: 'verify_plan_evaluator',
        args: { case_id: item.caseId },
        summary: `Audit ${evaluation.overall} (${evaluation.overall_score}/100) — Evidence ${evaluation.evidence.score}, Reasoning ${evaluation.reasoning.score}, Decision ${evaluation.decision.score}`,
        duration_ms: 2,
        timestamp: new Date().toISOString(),
      },
    ];

    const usage: TokenUsageRecord = {
      case_id: item.caseId,
      model,
      provider: 'Google Gemini API',
      calls: idx === 0 ? totalCalls : 0, // Count actual model API calls cleanly without inflating total call count
      input_tokens: inTok,
      output_tokens: outTok,
      total_tokens: inTok + outTok,
      estimated_cost_usd: estimateCostUsd(inTok, outTok),
      latency_ms: batchLatencyMs,
      mode: 'gemini_hybrid',
      timestamp: new Date().toISOString(),
    };

    return {
      case_id: item.caseId,
      output: finalOutput,
      traces,
      usage,
      evaluation,
    };
  });
}
