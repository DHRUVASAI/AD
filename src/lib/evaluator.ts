import type {
  CaseEvaluationVerdict,
  CaseEvidenceBundle,
  CheckDetail,
  OutputRow,
  TokenUsageRecord,
} from './types';
import { buildDeterministicPlan, checkSecondaryLimit, round2 } from './optimizer';

/**
 * Audits an agent's OutputRow against the raw SQLite evidence bundle across the 3 rubric pillars:
 *   1. Evidence (cutoff compliance, valid source IDs, scope coverage)
 *   2. Reasoning (metric math accuracy, secondary limit check accuracy, comparison grounding)
 *   3. Decision (budget reconciliation, zero violations on secondary/pending/ineligible/caps, objective fit)
 * Plus compares against sample_output.csv ground truth when available.
 */
export function evaluateAgentPlan(
  bundle: CaseEvidenceBundle,
  output: OutputRow
): CaseEvaluationVerdict {
  const { plan: refPlan, placements, abSummaries } = buildDeterministicPlan(bundle);
  const { request } = bundle;
  const cutoff = request.as_of;

  // Build lookup of all valid source IDs visible at or before cutoff
  const validSourceIds = new Set<string>([request.case_id, request.campaign_id]);
  const futureSourceIds = new Set<string>();

  for (const s of bundle.scopes) validSourceIds.add(s.scope_id);
  for (const a of [...bundle.ads, ...bundle.peer_ads]) validSourceIds.add(a.ad_id);
  for (const d of bundle.deliveries) {
    if (d.delivery_date <= cutoff) validSourceIds.add(d.delivery_id);
    else futureSourceIds.add(d.delivery_id);
  }
  for (const r of bundle.outcome_reports) {
    if (r.reported_on <= cutoff) validSourceIds.add(r.report_id);
    else futureSourceIds.add(r.report_id);
  }
  for (const r of bundle.secondary_reports) {
    if (r.reported_on <= cutoff) validSourceIds.add(r.report_id);
    else futureSourceIds.add(r.report_id);
  }
  for (const l of bundle.ad_limits) {
    if (l.reported_on <= cutoff && l.effective_on <= cutoff) validSourceIds.add(l.limit_id);
    else futureSourceIds.add(l.limit_id);
  }
  for (const t of bundle.ab_tests) {
    if (t.reported_on <= cutoff) validSourceIds.add(t.comparison_id);
    else futureSourceIds.add(t.comparison_id);
  }
  for (const v of bundle.video_segments) {
    if (v.reported_on <= cutoff) validSourceIds.add(v.segment_report_id);
    else futureSourceIds.add(v.segment_report_id);
  }

  // --- 1. EVIDENCE CHECK ---
  const evidenceNotes: string[] = [];
  let evidenceScore = 100;

  if (!output.evidence_refs || output.evidence_refs.length === 0) {
    evidenceScore -= 45;
    evidenceNotes.push('No evidence_refs cited.');
  } else {
    let leakedFuture = 0;
    let unknownRefs = 0;
    for (const ref of output.evidence_refs) {
      if (futureSourceIds.has(ref.source_id)) {
        leakedFuture++;
      } else if (!validSourceIds.has(ref.source_id)) {
        unknownRefs++;
      }
    }
    if (leakedFuture > 0) {
      evidenceScore -= 50;
      evidenceNotes.push(`Cutoff violation: cited ${leakedFuture} post-cutoff record(s) after ${cutoff}.`);
    }
    if (unknownRefs > 0) {
      evidenceScore -= Math.min(25, unknownRefs * 8);
      evidenceNotes.push(`${unknownRefs} evidence_ref source_id(s) did not match SQLite records.`);
    }
    if (leakedFuture === 0 && unknownRefs === 0) {
      evidenceNotes.push(`All ${output.evidence_refs.length} cited records are valid and on/before ${cutoff}.`);
    }
  }

  const evidence: CheckDetail = {
    passed: evidenceScore >= 75,
    score: Math.max(0, evidenceScore),
    notes: evidenceNotes,
  };

  // --- 2. REASONING CHECK ---
  const reasoningNotes: string[] = [];
  let reasoningScore = 100;

  if (placements.length > 0 && (!output.decision_metrics || output.decision_metrics.length === 0)) {
    reasoningScore -= 40;
    reasoningNotes.push('Missing decision_metrics for evaluated placements.');
  }

  const placementMap = new Map(placements.map((p) => [`${p.scope_id}::${p.ad_id}`, p]));
  let metricMismatches = 0;
  let limitCheckErrors = 0;

  for (const dm of output.decision_metrics ?? []) {
    const key = `${dm.scope?.scope_id}::${dm.ad_variant_id}`;
    const truth = placementMap.get(key);
    if (!truth) continue;

    // Verify secondary limit check logic matches status & operator
    if (dm.secondary) {
      const expectedMeets =
        dm.secondary.status === 'confirmed'
          ? checkSecondaryLimit(dm.secondary.value, request.secondary_operator, request.secondary_limit_pct)
          : null;
      if (dm.secondary.meets_limit !== expectedMeets) {
        limitCheckErrors++;
      }
      if (
        truth.secondary_status === 'confirmed' &&
        dm.secondary.status === 'confirmed' &&
        truth.secondary_value_pct !== null &&
        dm.secondary.value !== null &&
        Math.abs(truth.secondary_value_pct - dm.secondary.value) > 0.25
      ) {
        metricMismatches++;
      }
      if (truth.secondary_status === 'pending' && dm.secondary.status === 'confirmed') {
        metricMismatches++;
      }
    }
  }

  if (limitCheckErrors > 0) {
    reasoningScore -= Math.min(40, limitCheckErrors * 20);
    reasoningNotes.push(`${limitCheckErrors} secondary limit meets_limit check(s) inconsistent with operator/status.`);
  }
  if (metricMismatches > 0) {
    reasoningScore -= Math.min(35, metricMismatches * 15);
    reasoningNotes.push(`${metricMismatches} placement metric value(s) diverged from SQLite ground truth.`);
  }

  // Verify A/B tests present in DB were analyzed
  if (abSummaries.length > 0) {
    const analyzedIds = new Set(
      (output.comparisons ?? [])
        .filter((c) => c.status === 'analyzed' && c.comparison_id)
        .map((c) => c.comparison_id)
    );
    const missingTests = abSummaries.filter((t) => !analyzedIds.has(t.comparison_id));
    if (missingTests.length > 0) {
      reasoningScore -= 15;
      reasoningNotes.push(
        `Missed ${missingTests.length} completed A/B test(s): ${missingTests.map((t) => t.comparison_id).join(', ')}.`
      );
    } else {
      reasoningNotes.push(`Analyzed all ${abSummaries.length} completed A/B test(s).`);
    }
  }

  // Verify proposed test budget feasibility math when present
  for (const comp of output.comparisons ?? []) {
    if (comp.status === 'proposed' && comp.estimated_cost_usd != null && comp.available_for_test_usd != null) {
      if (Math.abs(comp.available_for_test_usd - output.unallocated_budget_usd) > 0.05) {
        reasoningScore -= 10;
        reasoningNotes.push('Proposed test available_for_test_usd does not match unallocated_budget_usd.');
      }
      const expectedFits = comp.estimated_cost_usd <= comp.available_for_test_usd + 1e-6;
      if (comp.fits_budget !== null && comp.fits_budget !== undefined && comp.fits_budget !== expectedFits) {
        reasoningScore -= 10;
        reasoningNotes.push('Proposed test fits_budget boolean disagrees with cost vs. unallocated budget.');
      }
    }
  }

  if (reasoningNotes.length === 0) {
    reasoningNotes.push('Metrics, secondary limit evaluations, and comparisons match SQLite evidence.');
  }

  const reasoning: CheckDetail = {
    passed: reasoningScore >= 75,
    score: Math.max(0, reasoningScore),
    notes: reasoningNotes,
  };

  // --- 3. DECISION CHECK ---
  const decisionNotes: string[] = [];
  let decisionScore = 100;

  const allocSum = round2((output.allocations ?? []).reduce((s, a) => s + Number(a.allocation_usd || 0), 0));
  const totalAccounted = round2(allocSum + Number(output.unallocated_budget_usd || 0));
  const budgetDiff = Math.abs(totalAccounted - request.budget_usd);

  if (budgetDiff > 0.05) {
    decisionScore -= 45;
    decisionNotes.push(
      `Budget reconciliation mismatch: allocations ($${allocSum}) + unallocated ($${output.unallocated_budget_usd}) = $${totalAccounted}, expected $${request.budget_usd}.`
    );
  }
  if (output.unallocated_budget_usd < -0.01) {
    decisionScore -= 40;
    decisionNotes.push(`Negative unallocated budget ($${output.unallocated_budget_usd}).`);
  }

  // Check every funded allocation for eligibility, cap compliance, and secondary guardrail compliance
  const scopeSpendMap = new Map<string, number>();
  const scopeLookup = new Map(bundle.scopes.map((s) => [s.scope_id, s]));

  for (const alloc of output.allocations ?? []) {
    if (alloc.allocation_usd <= 0) {
      decisionScore -= 10;
      decisionNotes.push(`Non-positive allocation ($${alloc.allocation_usd}) listed for ${alloc.ad_variant_id}.`);
      continue;
    }
    const scId = alloc.scope?.scope_id;
    const sc = scopeLookup.get(scId);
    if (!sc || sc.eligible !== 1) {
      decisionScore -= 40;
      decisionNotes.push(`Funded ineligible or unknown scope ${scId}.`);
    }
    scopeSpendMap.set(scId, round2((scopeSpendMap.get(scId) ?? 0) + alloc.allocation_usd));

    const truth = placementMap.get(`${scId}::${alloc.ad_variant_id}`);
    if (truth) {
      if (truth.secondary_meets_limit !== true) {
        decisionScore -= 45;
        decisionNotes.push(
          `Guardrail violation: funded ${alloc.ad_variant_id} in ${scId} with secondary status=${truth.secondary_status}, meets_limit=${truth.secondary_meets_limit}.`
        );
      }
      if (truth.outcome_status !== 'confirmed') {
        decisionScore -= 35;
        decisionNotes.push(`Funded placement ${alloc.ad_variant_id} in ${scId} with ${truth.outcome_status} outcomes.`);
      }
      if (alloc.allocation_usd > truth.max_allocatable_usd + 0.05) {
        decisionScore -= 25;
        decisionNotes.push(
          `Cap exceeded: funded $${alloc.allocation_usd} for ${alloc.ad_variant_id} in ${scId} (max allowed $${truth.max_allocatable_usd}).`
        );
      }
    }
  }

  for (const [scId, spent] of scopeSpendMap.entries()) {
    const sc = scopeLookup.get(scId);
    if (sc && sc.max_spend_usd !== null && spent > sc.max_spend_usd + 0.05) {
      decisionScore -= 30;
      decisionNotes.push(`Scope ${scId} total spend $${spent} exceeds cap $${sc.max_spend_usd}.`);
    }
  }

  if (!output.rationale || output.rationale.trim().length < 15) {
    decisionScore -= 10;
    decisionNotes.push('Rationale is empty or too terse.');
  }

  // Compare total allocated vs deterministic reference optimum
  const refAllocSum = round2(refPlan.allocations.reduce((s, a) => s + a.allocation_usd, 0));
  if (Math.abs(allocSum - refAllocSum) <= 1 && decisionNotes.length === 0) {
    decisionNotes.push(
      `Budget reconciled ($${allocSum} allocated, $${output.unallocated_budget_usd} unallocated); all guardrails and caps respected.`
    );
  } else if (decisionNotes.length === 0) {
    decisionNotes.push(
      `Budget reconciled ($${allocSum} allocated vs $${refAllocSum} reference optimum); all caps and guardrails respected.`
    );
  }

  const decision: CheckDetail = {
    passed: decisionScore >= 75,
    score: Math.max(0, decisionScore),
    notes: decisionNotes,
  };

  // --- SAMPLE GROUND TRUTH DIFF (when available on sample_marketing_requests) ---
  let sampleMatch: CaseEvaluationVerdict['sample_match'];
  if (bundle.sample_ground_truth) {
    const gt = bundle.sample_ground_truth;
    const gtKey = (a: { ad_variant_id: string; scope: { scope_id: string }; allocation_usd: number }) =>
      `${a.scope.scope_id}::${a.ad_variant_id}`;
    const gtMap = new Map(gt.allocations.map((a) => [gtKey(a), a.allocation_usd]));
    const predMap = new Map(output.allocations.map((a) => [gtKey(a), a.allocation_usd]));

    let exact = gtMap.size === predMap.size;
    if (exact) {
      for (const [k, v] of gtMap.entries()) {
        if (Math.abs((predMap.get(k) ?? -1) - v) > 0.5) {
          exact = false;
          break;
        }
      }
    }

    const unionKeys = new Set([...gtMap.keys(), ...predMap.keys()]);
    let sharedKeys = 0;
    for (const k of unionKeys) {
      if (gtMap.has(k) && predMap.has(k)) sharedKeys++;
    }
    const overlapPct = unionKeys.size === 0 ? 100 : round2((sharedKeys / unionKeys.size) * 100);
    const unallocDiff = round2(Math.abs(output.unallocated_budget_usd - gt.unallocated_budget_usd));
    const notes: string[] = [];
    if (exact) {
      notes.push('Exact allocation match with sample_output.csv ground truth.');
    } else {
      notes.push(
        `Ground truth allocated ${gt.allocations.map((a) => `${a.ad_variant_id}@${a.scope.scope_id}=$${a.allocation_usd}`).join(', ') || '$0'} (unallocated $${gt.unallocated_budget_usd}).`
      );
    }

    sampleMatch = {
      has_ground_truth: true,
      allocations_exact_match: exact,
      unallocated_diff_usd: unallocDiff,
      funded_ad_overlap_pct: overlapPct,
      notes,
    };
  }

  const overallScore = Math.round((evidence.score + reasoning.score + decision.score) / 3);
  const overall: 'PASS' | 'WARN' | 'FAIL' =
    evidence.passed && reasoning.passed && decision.passed
      ? 'PASS'
      : overallScore >= 60
        ? 'WARN'
        : 'FAIL';

  return {
    case_id: request.case_id,
    overall,
    overall_score: overallScore,
    evidence,
    reasoning,
    decision,
    sample_match: sampleMatch,
  };
}

/**
 * Generates `evaluation/evaluation.md` matching problem_statement.md requirements:
 * one verdict per scored case across Evidence, Reasoning, and Decision.
 */
export function generateEvaluationMarkdown(
  verdicts: CaseEvaluationVerdict[],
  datasetLabel: string
): string {
  const passCount = verdicts.filter((v) => v.overall === 'PASS').length;
  const warnCount = verdicts.filter((v) => v.overall === 'WARN').length;
  const failCount = verdicts.filter((v) => v.overall === 'FAIL').length;
  const avgScore =
    verdicts.length > 0
      ? round2(verdicts.reduce((s, v) => s + v.overall_score, 0) / verdicts.length)
      : 0;

  const sampleCases = verdicts.filter((v) => v.sample_match?.has_ground_truth);
  const sampleExact = sampleCases.filter((v) => v.sample_match?.allocations_exact_match).length;

  const lines: string[] = [
    `# Whole-Agent Evaluation Report (${datasetLabel})`,
    '',
    `- **Generated at**: ${new Date().toISOString()}`,
    `- **Total evaluated cases**: ${verdicts.length}`,
    `- **Verdict summary**: ${passCount} PASS · ${warnCount} WARN · ${failCount} FAIL`,
    `- **Average rubric score**: ${avgScore} / 100`,
  ];

  if (sampleCases.length > 0) {
    lines.push(
      `- **Sample ground-truth exact allocation match**: ${sampleExact} / ${sampleCases.length} (${round2((sampleExact / sampleCases.length) * 100)}%)`
    );
  }

  lines.push(
    '',
    '## Per-Case Verdicts',
    '',
    '| case_id | Verdict | Score | Evidence | Reasoning | Decision | Summary Notes |',
    '| --- | --- | ---: | ---: | ---: | ---: | --- |'
  );

  for (const v of verdicts) {
    const summary = [...v.evidence.notes, ...v.reasoning.notes, ...v.decision.notes]
      .join(' ')
      .replace(/\|/g, '/')
      .replace(/\n/g, ' ');
    lines.push(
      `| ${v.case_id} | **${v.overall}** | ${v.overall_score} | ${v.evidence.score} | ${v.reasoning.score} | ${v.decision.score} | ${summary} |`
    );
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Generates `evaluation/usage_report.md` matching problem_statement.md Token Usage and Cost Analysis spec.
 */
export function generateUsageReportMarkdown(usageRecords: TokenUsageRecord[]): string {
  const byModel = new Map<
    string,
    {
      provider: string;
      model: string;
      calls: number;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      cost_usd: number;
    }
  >();

  let totalCalls = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalTokens = 0;
  let totalCost = 0;

  for (const u of usageRecords) {
    const key = `${u.provider}::${u.model}`;
    const agg = byModel.get(key) ?? {
      provider: u.provider,
      model: u.model,
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cost_usd: 0,
    };
    agg.calls += u.calls;
    agg.input_tokens += u.input_tokens;
    agg.output_tokens += u.output_tokens;
    agg.total_tokens += u.total_tokens;
    agg.cost_usd += u.estimated_cost_usd;
    byModel.set(key, agg);

    totalCalls += u.calls;
    totalInput += u.input_tokens;
    totalOutput += u.output_tokens;
    totalTokens += u.total_tokens;
    totalCost += u.estimated_cost_usd;
  }

  const reqCount = Math.max(1, usageRecords.length);
  const avgTokens = Math.round(totalTokens / reqCount);
  const avgCost = totalCost / reqCount;

  const lines: string[] = [
    '# Token Usage and Cost Analysis',
    '',
    `- **Generated at**: ${new Date().toISOString()}`,
    `- **Requests processed**: ${usageRecords.length}`,
    `- **Total model calls**: ${totalCalls}`,
    `- **Total input tokens**: ${totalInput.toLocaleString('en-US')}`,
    `- **Total output tokens**: ${totalOutput.toLocaleString('en-US')}`,
    `- **Total tokens**: ${totalTokens.toLocaleString('en-US')}`,
    `- **Average tokens per request**: ${avgTokens.toLocaleString('en-US')}`,
    `- **Estimated total cost (USD)**: $${totalCost.toFixed(6)}`,
    `- **Estimated cost per request (USD)**: $${avgCost.toFixed(6)}`,
    '',
    '## Per-Model Breakdown',
    '',
    '| Provider | Model | Model Calls | Input Tokens | Output Tokens | Total Tokens | Estimated Cost (USD) |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const m of byModel.values()) {
    lines.push(
      `| ${m.provider} | \`${m.model}\` | ${m.calls} | ${m.input_tokens.toLocaleString('en-US')} | ${m.output_tokens.toLocaleString('en-US')} | ${m.total_tokens.toLocaleString('en-US')} | $${m.cost_usd.toFixed(6)} |`
    );
  }

  lines.push(
    `| **Total** | — | **${totalCalls}** | **${totalInput.toLocaleString('en-US')}** | **${totalOutput.toLocaleString('en-US')}** | **${totalTokens.toLocaleString('en-US')}** | **$${totalCost.toFixed(6)}** |`
  );
  lines.push('');

  return lines.join('\n');
}
