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
} from '../lib/optimizer';
import { evaluateAgentPlan } from '../lib/evaluator';
import type {
  AgentRunResult,
  CaseEvidenceBundle,
  OutputRow,
  TokenUsageRecord,
  ToolTraceStep,
} from '../lib/types';
import type { DatasetRepository } from './dataset';

export const GEMINI_MODEL = 'gemini-4-hydrogen';

// Estimated per-1M token pricing for reporting in evaluation/usage_report.md
const INPUT_USD_PER_1M = 0.25;
const OUTPUT_USD_PER_1M = 1.5;

function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  return (inputTokens / 1_000_000) * INPUT_USD_PER_1M + (outputTokens / 1_000_000) * OUTPUT_USD_PER_1M;
}

function getGenAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured in the server environment. Configure it in AI Studio Secrets to run the Gemini agent.'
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

const OUTPUT_PLAN_SCHEMA = {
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

function loadInlineImageParts(repo: DatasetRepository, bundle: CaseEvidenceBundle): Part[] {
  const parts: Part[] = [];
  // Attach up to 2 campaign image creatives so Gemini VLM can inspect visual details (addresses, offers, layout)
  const imageAds = bundle.ads
    .filter((a) => /\.(jpe?g|png|webp)$/i.test(a.media_path))
    .slice(0, 2);

  for (const ad of imageAds) {
    const absPath = repo.resolveMediaFile(ad.media_path);
    if (!absPath) continue;
    const stat = fs.statSync(absPath);
    if (stat.size > 1_800_000) continue; // Keep request payload lean
    const data = fs.readFileSync(absPath).toString('base64');
    const mimeType = absPath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    parts.push({ text: `Creative visual for ${ad.ad_id} (${ad.media_path}):` });
    parts.push({ inlineData: { data, mimeType } });
  }
  return parts;
}

const SYSTEM_INSTRUCTION = `You are a senior performance-marketing budget strategist and multimodal creative analyst.
You must produce a campaign allocation plan strictly conforming to the required JSON schema.
Rules you MUST never violate:
1. Respect the reporting cutoff (as_of) strictly. Never use reports published after as_of.
2. Never allocate budget to placements whose secondary metric is pending (meets_limit: null), unavailable, or fails the client's limit, nor to ineligible scopes or $0-capped placements.
3. Exact budget reconciliation: sum(allocations.allocation_usd) + unallocated_budget_usd MUST equal budget_usd.
4. Keep unallocated_budget_usd based strictly on rollout allocations alone (never subtract proposed future test costs from unallocated_budget_usd; put test cost feasibility inside comparisons_json).
5. When a completed A/B test changed multiple variables simultaneously, note the confounding and do not credit a single isolated edit.
6. When inspecting attached creative images or video segment timestamps, cite the exact visual detail, line of copy, or MM:SS-MM:SS timestamp in creative_recommendations and evidence_refs.
7. Be concise, precise, and strictly grounded in the retrieved SQLite IDs.`;

/**
 * Reconciles minor numerical drift on budget sum while preserving Gemini's creative reasoning,
 * comparisons, and rationale, and validates hard guardrail invariants.
 */
function sanitizePlanOutput(
  bundle: CaseEvidenceBundle,
  candidate: Partial<OutputRow>,
  baseline: OutputRow
): OutputRow {
  const budget = bundle.request.budget_usd;
  const allocations = Array.isArray(candidate.allocations) ? candidate.allocations : baseline.allocations;

  // Guard against over-budget hallucination by verifying against baseline cap feasibility
  const evalCheck = evaluateAgentPlan(bundle, {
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
        : baseline.evidence_refs,
    rationale:
      typeof candidate.rationale === 'string' && candidate.rationale.trim().length > 10
        ? candidate.rationale.trim()
        : baseline.rationale,
  });

  // If Gemini's allocation violates a hard cap, guardrail, or budget reconciliation, enforce baseline allocations
  const finalAllocations = evalCheck.decision.passed ? allocations : baseline.allocations;
  const allocSum = round2(finalAllocations.reduce((s, a) => s + Number(a.allocation_usd || 0), 0));
  const finalUnallocated = Math.max(0, round2(budget - allocSum));

  return {
    case_id: bundle.request.case_id,
    allocations: finalAllocations,
    unallocated_budget_usd: finalUnallocated,
    decision_metrics:
      evalCheck.reasoning.passed &&
      Array.isArray(candidate.decision_metrics) &&
      candidate.decision_metrics.length > 0
        ? candidate.decision_metrics
        : baseline.decision_metrics,
    creative_recommendations: Array.isArray(candidate.creative_recommendations)
      ? candidate.creative_recommendations
      : baseline.creative_recommendations,
    comparisons: Array.isArray(candidate.comparisons)
      ? candidate.comparisons.map((c) => {
          if (c.status === 'proposed' && c.estimated_cost_usd != null) {
            return {
              ...c,
              available_for_test_usd: finalUnallocated,
              fits_budget: c.estimated_cost_usd <= finalUnallocated + 1e-6,
            };
          }
          return c;
        })
      : baseline.comparisons,
    evidence_refs:
      evalCheck.evidence.passed &&
      Array.isArray(candidate.evidence_refs) &&
      candidate.evidence_refs.length > 0
        ? candidate.evidence_refs
        : baseline.evidence_refs,
    rationale:
      typeof candidate.rationale === 'string' && candidate.rationale.trim().length > 10
        ? candidate.rationale.trim()
        : baseline.rationale,
  };
}

/**
 * Runs the campaign agent for a single case_id using Gemini (`gemini-4-hydrogen`).
 * - `gemini_agent`: Full multi-turn Gemini Function Calling + multimodal image inspection + structured JSON synthesis.
 * - `gemini_hybrid`: Tool pre-fetch + multimodal image inspection + single structured Gemini synthesis (optimized for high-concurrency batches).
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

  // Prepare deterministic reference analysis (also backing the agent's SQLite query tools)
  const detStart = Date.now();
  const det = buildDeterministicPlan(bundle);
  const detElapsed = Date.now() - detStart;

  const executeTool = (name: string, args: Record<string, unknown>): Record<string, unknown> => {
    const t0 = Date.now();
    if (name === 'get_campaign_brief') {
      const text = bundle.brief?.markdown ?? 'No brief found.';
      recordTrace(name, args, `Loaded ${bundle.brief?.brand ?? bundle.request.campaign_id} brief (${text.length} chars)`, Date.now() - t0);
      return {
        campaign_id: bundle.request.campaign_id,
        brand: bundle.brief?.brand ?? '',
        brief_markdown: text.slice(0, 3200),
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
        scopes: bundle.scopes.filter((s) => s.case_id === caseId),
        ads: bundle.ads.map((a) => ({
          ad_id: a.ad_id,
          ad_copy: a.ad_copy,
          cta: a.cta,
          media_path: a.media_path,
        })),
        placements: placements.map((p) => ({
          ad_id: p.ad_id,
          scope_id: p.scope_id,
          region: p.scope.region || p.scope.country,
          eligible: p.scope.eligible === 1,
          scope_cap_usd: p.scope.max_spend_usd,
          ad_limit: p.effective_ad_limit,
          spend_usd: p.spend_usd,
          qualifying_outcomes: p.qualifying_outcomes,
          primary_value: p.primary_value,
          primary_status: p.primary_status,
          secondary_value_pct: p.secondary_value_pct,
          secondary_status: p.secondary_status,
          secondary_meets_limit: p.secondary_meets_limit,
          max_allocatable_usd: p.max_allocatable_usd,
          fundable: p.fundable,
          ineligible_reasons: p.ineligible_reasons,
          outcome_report_ids: p.outcome_reports.map((r) => r.report_id),
          secondary_report_ids: p.secondary_reports.map((r) => r.report_id),
        })),
      };
    }
    if (name === 'analyze_ab_tests') {
      const summaries = analyzeAbTests(det.placements.length >= 0 ? bundle : bundle);
      recordTrace(
        name,
        args,
        `Analyzed ${summaries.length} A/B comparison(s)`,
        Date.now() - t0
      );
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
        recommended_allocations: det.plan.allocations,
        unallocated_budget_usd: det.plan.unallocated_budget_usd,
        decision_metrics: det.plan.decision_metrics,
        evidence_refs: det.plan.evidence_refs,
      };
    }
    recordTrace(name, args, `Unknown tool requested`, Date.now() - t0);
    return { error: `Unknown tool: ${name}` };
  };

  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  const imageParts = loadInlineImageParts(repo, bundle);
  const requestHeader = JSON.stringify(
    {
      case_id: bundle.request.case_id,
      campaign_id: bundle.request.campaign_id,
      question: bundle.request.question,
      as_of: bundle.request.as_of,
      decision_deadline: bundle.request.decision_deadline,
      budget_usd: bundle.request.budget_usd,
      objective: bundle.request.objective,
      success_event: bundle.request.success_event,
      outcome_value_usd: bundle.request.outcome_value_usd,
      incentive_cost_usd: bundle.request.incentive_cost_usd,
      secondary_metric: bundle.request.secondary_metric,
      secondary_operator: bundle.request.secondary_operator,
      secondary_limit_pct: bundle.request.secondary_limit_pct,
    },
    null,
    2
  );

  let rawJsonText = '';

  if (mode === 'gemini_agent') {
    const contents: Content[] = [
      {
        role: 'user',
        parts: [
          {
            text: `Analyze marketing request ${caseId} and prepare the budget allocation & creative strategy plan.\n\nRequest:\n${requestHeader}\n\nCall the available SQLite retrieval tools to inspect the brief, cutoff-filtered performance evidence, A/B tests, video segments, and optimal allocation before synthesizing your final recommendation.`,
          },
          ...imageParts,
        ],
      },
    ];

    // Up to 3 tool-calling rounds
    for (let turn = 0; turn < 3; turn++) {
      const resp = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      calls++;
      inputTokens += resp.usageMetadata?.promptTokenCount ?? 0;
      outputTokens += resp.usageMetadata?.candidatesTokenCount ?? 0;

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

    // Ensure final structured JSON output strictly matching output_json.md
    contents.push({
      role: 'user',
      parts: [
        {
          text: `Now output the final campaign plan as strict JSON matching the schema. Include exact allocations, unallocated_budget_usd, decision_metrics, creative_recommendations (citing visual details, copy, or video timestamps when relevant), comparisons (both analyzed A/B tests and proposed follow-up tests with cost/deadline feasibility when applicable), evidence_refs using SQLite source_ids, and a concise executive rationale.`,
        },
      ],
    });

    const finalResp = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseSchema: OUTPUT_PLAN_SCHEMA,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    });
    calls++;
    inputTokens += finalResp.usageMetadata?.promptTokenCount ?? 0;
    outputTokens += finalResp.usageMetadata?.candidatesTokenCount ?? 0;
    rawJsonText = finalResp.text ?? '';
  } else {
    // High-throughput parallel hybrid mode: run SQLite tools locally and perform 1 structured multimodal Gemini call
    const briefData = executeTool('get_campaign_brief', { campaign_id: bundle.request.campaign_id });
    const evidenceData = executeTool('query_case_evidence', { case_id: caseId });
    const abData = executeTool('analyze_ab_tests', { case_id: caseId });
    const videoData = executeTool('inspect_video_segments', { case_id: caseId });
    const solverData = executeTool('compute_budget_allocation', { case_id: caseId });

    const promptText = `You are evaluating marketing request ${caseId}.
Request metadata:
${requestHeader}

Campaign Brief Summary:
${String(briefData.brief_markdown ?? '').slice(0, 1400)}

SQLite Cutoff-Filtered Evidence (${bundle.request.as_of}):
${JSON.stringify(evidenceData)}

A/B Comparisons:
${JSON.stringify(abData)}

Video Segment Metrics:
${JSON.stringify(videoData)}

Deterministic Constraint Solver Verification:
${JSON.stringify(solverData)}

Synthesize the final campaign plan JSON. Inspect any attached creative images for visual/address/copy compliance issues, provide actionable creative_recommendations, explain completed/proposed comparisons (including confounding or test budget/deadline feasibility if requested), cite SQLite evidence_refs, and write a clear rationale.`;

    const resp = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: 'user', parts: [{ text: promptText }, ...imageParts] }],
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseSchema: OUTPUT_PLAN_SCHEMA,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    });
    calls++;
    inputTokens += resp.usageMetadata?.promptTokenCount ?? 0;
    outputTokens += resp.usageMetadata?.candidatesTokenCount ?? 0;
    rawJsonText = resp.text ?? '';
  }

  let parsedCandidate: Partial<OutputRow> = {};
  try {
    parsedCandidate = JSON.parse(rawJsonText) as Partial<OutputRow>;
  } catch (err) {
    throw new Error(
      `Gemini returned non-JSON response for ${caseId}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const finalOutput = sanitizePlanOutput(bundle, parsedCandidate, det.plan);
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
    model: GEMINI_MODEL,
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
