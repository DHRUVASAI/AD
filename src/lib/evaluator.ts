import type {
  CaseEvaluationVerdict,
  CaseEvidenceBundle,
  CheckDetail,
  OutputRow,
  TokenUsageRecord,
} from './types';
import { buildDeterministicPlan, checkSecondaryLimit, round2 } from './optimizer';

const LEAKAGE_RULES: Array<{ label: string; regex: RegExp }> = [
  {
    label: 'self-talk/hesitation',
    regex: /\b(wait,|wait\b|hold on|hmm|oops|sorry|my mistake|on second thought|correction:|re-?check|re-?verify|recalculate)\b/i,
  },
  {
    label: 'first-person-scratchpad',
    regex: /\b(let['’]?s verify|let['’]?s check|let me verify|let me check|i need to verify|looking closely|looking again)\b/i,
  },
  {
    label: 'rhetorical-question-in-rationale',
    regex: /\?/,
  },
  {
    label: 'internal-solver-or-prompt-reference',
    regex: /\b(verified optimal|verified allocation|verified_allocations|provided in the evidence|as provided|optimal allocation|allocation rules|deterministic solver|constraint solver|evidence bundle|json payload|input payload|system prompt|pre-?computed|based on the verified)\b/i,
  },
];

/**
 * Inspects a rationale string for leaked chain-of-thought self-talk, rhetorical questions,
 * or references to internal solver/prompt artifacts.
 */
export function detectRationaleLeakage(rationale: string): string[] {
  if (!rationale) return [];
  const findings: string[] = [];
  for (const rule of LEAKAGE_RULES) {
    const m = rationale.match(rule.regex);
    if (m) {
      findings.push(`${rule.label} ("${m[0]}")`);
    }
  }
  return findings;
}

/**
 * Audits an agent's OutputRow against the raw SQLite evidence bundle across the 3 rubric pillars:
 *   1. Evidence (cutoff compliance, valid source IDs, citation completeness for limits/tests/peer refs)
 *   2. Reasoning (metric math, secondary limit logic, A/B confounding & comparison coverage,
 *      creative grounding, rationale quality & anti-leakage)
 *   3. Decision (budget reconciliation, guardrail/cap/indivisible-block compliance, objective optimality)
 * Produces honest PASS / WARN / FAIL verdicts rather than rubber-stamping perfection.
 */
export function evaluateAgentPlan(
  bundle: CaseEvidenceBundle,
  output: OutputRow
): CaseEvaluationVerdict {
  const {
    plan: refPlan,
    placements,
    abSummaries,
    videoInsights,
    constraints,
    testFeasibility,
    disappointingLaunchStatus,
  } = buildDeterministicPlan(bundle);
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
  let hasCutoffViolation = false;

  const citedIds = new Set((output.evidence_refs ?? []).map((r) => r.source_id));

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
      hasCutoffViolation = true;
      evidenceScore -= 50;
      evidenceNotes.push(`Cutoff violation: cited ${leakedFuture} post-cutoff record(s) after ${cutoff}.`);
    }
    if (unknownRefs > 0) {
      evidenceScore -= Math.min(25, unknownRefs * 8);
      evidenceNotes.push(`${unknownRefs} evidence_ref source_id(s) did not match SQLite records.`);
    }

    // Check completeness of key cutoff-visible citations
    const missingLimits = placements
      .map((p) => p.effective_ad_limit?.limit_id)
      .filter((id): id is string => typeof id === 'string' && !citedIds.has(id));
    if (missingLimits.length > 0) {
      evidenceScore -= 6;
      evidenceNotes.push(`Omitted effective ad_limit citation(s): ${[...new Set(missingLimits)].join(', ')}.`);
    }

    const missingAbRefs = abSummaries
      .map((a) => a.comparison_id)
      .filter((id) => !citedIds.has(id));
    if (missingAbRefs.length > 0) {
      evidenceScore -= 8;
      evidenceNotes.push(`Omitted completed A/B test citation(s): ${missingAbRefs.join(', ')}.`);
    }

    if (
      constraints.referenceDeliveryId &&
      validSourceIds.has(constraints.referenceDeliveryId) &&
      !citedIds.has(constraints.referenceDeliveryId)
    ) {
      evidenceScore -= 6;
      evidenceNotes.push(`Omitted requested reference delivery ${constraints.referenceDeliveryId}.`);
    }

    if (evidenceNotes.length === 0) {
      evidenceNotes.push(`All ${output.evidence_refs.length} cited records are valid and on/before ${cutoff}.`);
    }
  }

  const evidence: CheckDetail = {
    passed: evidenceScore >= 75 && !hasCutoffViolation,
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

  // 2a. Completed A/B test coverage & confounding check
  const analyzedComps = (output.comparisons ?? []).filter((c) => c.status === 'analyzed' && c.comparison_id);
  const proposedComps = (output.comparisons ?? []).filter((c) => c.status === 'proposed');

  if (abSummaries.length > 0) {
    const analyzedIds = new Set(analyzedComps.map((c) => c.comparison_id));
    const missingTests = abSummaries.filter((t) => !analyzedIds.has(t.comparison_id));
    if (missingTests.length > 0) {
      reasoningScore -= 15;
      reasoningNotes.push(
        `Missed ${missingTests.length} completed A/B test(s): ${missingTests.map((t) => t.comparison_id).join(', ')}.`
      );
    }

    const confoundedTests = abSummaries.filter((t) => t.is_confounded);
    if (confoundedTests.length > 0) {
      const textToScan = [
        ...analyzedComps.map((c) => c.finding ?? ''),
        output.rationale ?? '',
      ].join(' ');
      const mentionsConfounding =
        /confound|multiple variables|two changes|both[^.]{0,40}changed|cannot isolate|cannot credit|full-ad comparison|cta[^.]{0,30}also|simultaneous/i.test(
          textToScan
        );
      if (!mentionsConfounding) {
        reasoningScore -= 10;
        reasoningNotes.push(
          `Confounded A/B test (${confoundedTests.map((t) => t.comparison_id).join(', ')}) did not explicitly flag multi-variable confounding.`
        );
      }
    }
  }

  // 2b. Proposed comparison coverage check
  const hasConfounded = abSummaries.some((a) => a.is_confounded);
  const expectsProposedTest =
    disappointingLaunchStatus === 'settled_zero' ||
    (disappointingLaunchStatus !== 'pending' &&
      ((hasConfounded && constraints.requiresSingleVariableTest) ||
        constraints.asksForTestDesign ||
        constraints.asksForPeerInspiration ||
        (constraints.asksForVideoOpeningEdit && videoInsights.length > 0) ||
        testFeasibility !== null));

  if (expectsProposedTest && proposedComps.length === 0) {
    reasoningScore -= 12;
    reasoningNotes.push('Missing proposed follow-up comparison required by request/evidence.');
  }

  if (disappointingLaunchStatus === 'pending' && proposedComps.length > 0) {
    reasoningScore -= 12;
    reasoningNotes.push(
      `Prematurely proposed a creative revision test for ${constraints.disappointingLaunchTargetAd} while its cohort is still pending settlement.`
    );
  }

  // Verify proposed test budget & deadline feasibility math when present
  for (const comp of proposedComps) {
    if (comp.estimated_cost_usd != null && comp.available_for_test_usd != null) {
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
    if (
      testFeasibility?.fits_deadline != null &&
      comp.fits_deadline !== undefined &&
      comp.fits_deadline !== null &&
      comp.fits_deadline !== testFeasibility.fits_deadline
    ) {
      reasoningScore -= 8;
      reasoningNotes.push(
        `Proposed test fits_deadline (${comp.fits_deadline}) disagrees with signed production schedule (${testFeasibility.result_date} vs ${testFeasibility.deadline}).`
      );
    }
  }

  // 2c. Creative recommendation coverage & grounding check
  const knownAdIds = new Set([...bundle.ads, ...bundle.peer_ads].map((a) => a.ad_id));
  const creativeRecs = output.creative_recommendations ?? [];
  const expectsCreativeRec =
    (constraints.asksForVideoOpeningEdit && videoInsights.length > 0) ||
    constraints.asksForPeerInspiration ||
    disappointingLaunchStatus === 'settled_zero';

  if (expectsCreativeRec && creativeRecs.length === 0) {
    reasoningScore -= 10;
    reasoningNotes.push('Missing creative_recommendations for a creative/peer/video-edit request.');
  }

  if (videoInsights.length > 0 && creativeRecs.length > 0) {
    const hasTimestamp = creativeRecs.some((cr) =>
      /\d{1,2}:\d{2}/.test(`${cr.reference ?? ''} ${cr.proposed_change ?? ''}`)
    );
    if (!hasTimestamp) {
      reasoningScore -= 10;
      reasoningNotes.push('Video creative recommendation did not cite an exact MM:SS timestamp from video_segment_metrics.');
    }
  }

  // Check if an active ad_limit contains a mandatory artwork/visual clearance requirement that went uncited
  const artworkClearanceLimits = placements
    .map((p) => p.effective_ad_limit)
    .filter((l): l is NonNullable<typeof l> =>
      Boolean(l?.reason && /cleared render|top \d+%|artwork|side-on view|must be displayed|storefront photo/i.test(l.reason))
    );
  if (artworkClearanceLimits.length > 0) {
    const combinedOutText = [
      output.rationale ?? '',
      ...creativeRecs.map((c) => `${c.element} ${c.proposed_change} ${c.reference ?? ''}`),
    ].join(' ');
    const mentionsClearance =
      /\b(76%|crop|render|clearance|storefront|address|side-on|framing|approved cut|artwork|overlay)\b/i.test(
        combinedOutText
      );
    if (!mentionsClearance) {
      reasoningScore -= 8;
      reasoningNotes.push(
        `Signed creative/artwork clearance rule (${artworkClearanceLimits[0].limit_id}) was not explicitly addressed in creative_recommendations or rationale.`
      );
    }
  }

  let ungroundedCreative = 0;
  let vagueCreative = 0;
  for (const cr of creativeRecs) {
    if (cr.ad_variant_id !== null && cr.ad_variant_id !== '' && !knownAdIds.has(cr.ad_variant_id)) {
      ungroundedCreative++;
    }
    if (!cr.proposed_change || cr.proposed_change.trim().length < 18) {
      vagueCreative++;
    }
  }
  if (ungroundedCreative > 0) {
    reasoningScore -= Math.min(16, ungroundedCreative * 8);
    reasoningNotes.push(`${ungroundedCreative} creative recommendation(s) referenced an unknown ad_variant_id.`);
  }
  if (vagueCreative > 0) {
    reasoningScore -= Math.min(12, vagueCreative * 6);
    reasoningNotes.push(`${vagueCreative} creative recommendation(s) had overly vague proposed_change copy.`);
  }

  // 2d. Rationale hygiene, leakage detection, allocation consistency, quantitative specificity, and plan-change awareness
  const rationaleText = (output.rationale ?? '').trim();
  const leakageFindings = detectRationaleLeakage(rationaleText);
  if (leakageFindings.length > 0) {
    reasoningScore -= Math.min(45, leakageFindings.length * 25);
    reasoningNotes.push(`Rationale leakage detected: ${leakageFindings.join('; ')}.`);
  }

  // Verify every funded ad_variant_id in allocations is actually cited in the rationale
  const missingFundedInRationale = (output.allocations ?? [])
    .map((a) => a.ad_variant_id)
    .filter((id) => {
      const numOnly = id.replace(/^ad_/i, '');
      const rx = new RegExp(`\\b(${id}|ad\\s*${numOnly})\\b`, 'i');
      return !rx.test(rationaleText);
    });
  if (missingFundedInRationale.length > 0 && rationaleText.length >= 15) {
    reasoningScore -= 18;
    reasoningNotes.push(
      `Rationale failed to cite funded ad_variant_id(s): ${[...new Set(missingFundedInRationale)].join(', ')}.`
    );
  }

  const numericMatches = rationaleText.match(/\$?\d+(?:,\d{3})*(?:\.\d+)?%?/g) ?? [];
  if (rationaleText.length >= 15 && numericMatches.length < 2) {
    reasoningScore -= 6;
    reasoningNotes.push('Rationale lacks concrete quantitative metrics (< 2 numeric figures cited).');
  }

  const hasBlockedOrUnallocated =
    output.unallocated_budget_usd > 0 || placements.some((p) => !p.fundable);
  if (hasBlockedOrUnallocated && rationaleText.length >= 15) {
    const mentionsChangeCondition =
      /\b(would (?:be )?(?:change|alter|shift|update|require|enable|unlock|justify|revisit|expand|allow|trigger)|will (?:change|alter|shift|update|revisit|depend)|alter(?:ing)? (?:this|the)|change(?:s)? (?:this|the|to)|adjust(?:ing|ments?) (?:this|the|to)|revisit|reallocat|unless|depends on|unlocking|requires? (?:confirmation|additional|at least|higher|lower|revised|new|updated|changes?|settled)|if\s+[^.]{3,55}(?:settle|change|shift|drop|rise|exceed|breach|improv|relax|increase|update|clear|approv|lower|higher|new|revised|open|become)|once\s+[^.]{2,45}(?:settle|clear|report|approv|confirm)|wait(?:ing)?\s+(?:for|until)\s+[^.]{2,35}settle)\b/i.test(
        rationaleText
      );
    if (!mentionsChangeCondition) {
      reasoningScore -= 8;
      reasoningNotes.push('Rationale does not explicitly state what concrete change or settlement would alter the plan.');
    }
  }

  if (output.unallocated_budget_usd > 0 && rationaleText.length >= 15) {
    const unallocInt = Math.round(output.unallocated_budget_usd);
    const citesUnalloc = new RegExp(`(\\$?${unallocInt}(?:\\.\\d+)?|unallocated|remaining|left open|held back|reserve)`, 'i').test(
      rationaleText
    );
    if (!citesUnalloc) {
      reasoningScore -= 6;
      reasoningNotes.push(`Rationale does not account for the $${output.unallocated_budget_usd} unallocated balance.`);
    }
  }

  if (reasoningNotes.length === 0) {
    reasoningNotes.push('Metrics, guardrails, comparisons, creative grounding, and client rationale all verified.');
  }

  const reasoning: CheckDetail = {
    passed: reasoningScore >= 75 && leakageFindings.length === 0,
    score: Math.max(0, reasoningScore),
    notes: reasoningNotes,
  };

  // --- 3. DECISION CHECK ---
  const decisionNotes: string[] = [];
  let decisionScore = 100;
  let hasHardDecisionViolation = false;

  const allocSum = round2((output.allocations ?? []).reduce((s, a) => s + Number(a.allocation_usd || 0), 0));
  const totalAccounted = round2(allocSum + Number(output.unallocated_budget_usd || 0));
  const budgetDiff = Math.abs(totalAccounted - request.budget_usd);

  if (budgetDiff > 0.05) {
    hasHardDecisionViolation = true;
    decisionScore -= 45;
    decisionNotes.push(
      `Budget reconciliation mismatch: allocations ($${allocSum}) + unallocated ($${output.unallocated_budget_usd}) = $${totalAccounted}, expected $${request.budget_usd}.`
    );
  }
  if (output.unallocated_budget_usd < -0.01) {
    hasHardDecisionViolation = true;
    decisionScore -= 40;
    decisionNotes.push(`Negative unallocated budget ($${output.unallocated_budget_usd}).`);
  }

  if (constraints.indivisibleSingleBlock && (output.allocations ?? []).length > 1) {
    hasHardDecisionViolation = true;
    decisionScore -= 35;
    decisionNotes.push('Indivisible single-block constraint violated: budget split across multiple blocks.');
  }
  if (constraints.fullBudgetAlternatives && (output.allocations ?? []).length > 1) {
    hasHardDecisionViolation = true;
    decisionScore -= 35;
    decisionNotes.push('Full-budget alternatives constraint violated: funded more than one mutually exclusive option.');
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
      hasHardDecisionViolation = true;
      decisionScore -= 40;
      decisionNotes.push(`Funded ineligible or unknown scope ${scId}.`);
    }
    scopeSpendMap.set(scId, round2((scopeSpendMap.get(scId) ?? 0) + alloc.allocation_usd));

    const truth = placementMap.get(`${scId}::${alloc.ad_variant_id}`);
    if (truth) {
      if (truth.secondary_meets_limit !== true) {
        hasHardDecisionViolation = true;
        decisionScore -= 45;
        decisionNotes.push(
          `Guardrail violation: funded ${alloc.ad_variant_id} in ${scId} with secondary status=${truth.secondary_status}, meets_limit=${truth.secondary_meets_limit}.`
        );
      }
      if (truth.outcome_status !== 'confirmed') {
        hasHardDecisionViolation = true;
        decisionScore -= 35;
        decisionNotes.push(`Funded placement ${alloc.ad_variant_id} in ${scId} with ${truth.outcome_status} outcomes.`);
      }
      if (alloc.allocation_usd > truth.max_allocatable_usd + 0.05) {
        hasHardDecisionViolation = true;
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
      hasHardDecisionViolation = true;
      decisionScore -= 30;
      decisionNotes.push(`Scope ${scId} total spend $${spent} exceeds cap $${sc.max_spend_usd}.`);
    }
  }

  if (rationaleText.length < 15) {
    decisionScore -= 15;
    decisionNotes.push('Rationale is empty or too terse.');
  }

  // Compare total allocated vs deterministic reference optimum
  const refAllocSum = round2(refPlan.allocations.reduce((s, a) => s + a.allocation_usd, 0));
  const allocGap = Math.abs(allocSum - refAllocSum);
  if (allocGap > 1) {
    decisionScore -= allocGap > request.budget_usd * 0.1 ? 15 : 8;
    decisionNotes.push(
      `Allocation total ($${allocSum}) differs from reference feasible optimum ($${refAllocSum}).`
    );
  } else if (decisionNotes.length === 0) {
    decisionNotes.push(
      `Budget reconciled ($${allocSum} allocated, $${output.unallocated_budget_usd} unallocated); all guardrails and caps respected.`
    );
  }

  const decision: CheckDetail = {
    passed: decisionScore >= 75 && !hasHardDecisionViolation,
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
  let overall: 'PASS' | 'WARN' | 'FAIL';
  if (hasCutoffViolation || hasHardDecisionViolation || overallScore < 65) {
    overall = 'FAIL';
  } else if (
    leakageFindings.length > 0 ||
    !evidence.passed ||
    !reasoning.passed ||
    !decision.passed ||
    evidence.score < 95 ||
    reasoning.score < 95 ||
    decision.score < 95
  ) {
    overall = 'WARN';
  } else {
    overall = 'PASS';
  }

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
 * diagnostic summary + one verdict per scored case across Evidence, Reasoning, and Decision.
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
  const avgEvidence =
    verdicts.length > 0
      ? round2(verdicts.reduce((s, v) => s + v.evidence.score, 0) / verdicts.length)
      : 0;
  const avgReasoning =
    verdicts.length > 0
      ? round2(verdicts.reduce((s, v) => s + v.reasoning.score, 0) / verdicts.length)
      : 0;
  const avgDecision =
    verdicts.length > 0
      ? round2(verdicts.reduce((s, v) => s + v.decision.score, 0) / verdicts.length)
      : 0;

  const leakageCount = verdicts.filter((v) =>
    v.reasoning.notes.some((n) => /Rationale leakage/i.test(n))
  ).length;
  const guardrailBreaches = verdicts.filter((v) =>
    v.decision.notes.some((n) => /Guardrail violation|Cap exceeded|Funded ineligible/i.test(n))
  ).length;
  const cutoffBreaches = verdicts.filter((v) =>
    v.evidence.notes.some((n) => /Cutoff violation/i.test(n))
  ).length;
  const compWarnings = verdicts.filter((v) =>
    v.reasoning.notes.some((n) => /Missing proposed|Missed \d+ completed A\/B|Confounded A\/B|Prematurely proposed/i.test(n))
  ).length;
  const creativeWarnings = verdicts.filter((v) =>
    v.reasoning.notes.some((n) => /creative recommendation|Missing creative_recommendations|Video creative/i.test(n))
  ).length;

  const sampleCases = verdicts.filter((v) => v.sample_match?.has_ground_truth);
  const sampleExact = sampleCases.filter((v) => v.sample_match?.allocations_exact_match).length;

  const lines: string[] = [
    `# Whole-Agent Evaluation Report (${datasetLabel})`,
    '',
    `- **Generated at**: ${new Date().toISOString()}`,
    `- **Total evaluated cases**: ${verdicts.length}`,
    `- **Verdict summary**: ${passCount} PASS · ${warnCount} WARN · ${failCount} FAIL`,
    `- **Average rubric score**: ${avgScore} / 100 (Evidence ${avgEvidence} · Reasoning ${avgReasoning} · Decision ${avgDecision})`,
  ];

  if (sampleCases.length > 0) {
    lines.push(
      `- **Sample ground-truth exact allocation match**: ${sampleExact} / ${sampleCases.length} (${round2((sampleExact / sampleCases.length) * 100)}%)`
    );
  }

  lines.push(
    '',
    '## Rubric Diagnostic Checks',
    '',
    '| Audit Check | Flagged Cases | Status |',
    '| --- | ---: | --- |',
    `| Post-cutoff evidence leakage (\`reported_on > as_of\`) | ${cutoffBreaches} | ${cutoffBreaches === 0 ? 'CLEAN' : 'BREACH'} |`,
    `| Secondary guardrail / cap / eligibility violations | ${guardrailBreaches} | ${guardrailBreaches === 0 ? 'CLEAN' : 'BREACH'} |`,
    `| Rationale self-talk or internal solver-artifact leakage | ${leakageCount} | ${leakageCount === 0 ? 'CLEAN' : 'FLAGGED'} |`,
    `| A/B comparison coverage, confounding & deadline flags | ${compWarnings} | ${compWarnings === 0 ? 'CLEAN' : 'WARN'} |`,
    `| Creative grounding, unknown ad IDs & timestamp flags | ${creativeWarnings} | ${creativeWarnings === 0 ? 'CLEAN' : 'WARN'} |`,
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
