import type {
  AbTestRecord,
  AdLimitRecord,
  AdRecord,
  AllocationEntry,
  CaseEvidenceBundle,
  CaseScopeRecord,
  ComparisonEntry,
  CreativeRecommendationEntry,
  DecisionMetricEntry,
  DeliveryRecord,
  EvidenceRefEntry,
  MarketingRequest,
  MetricStatus,
  OutcomeReportRecord,
  OutputRow,
  SecondaryReportRecord,
  VideoSegmentMetricRecord,
} from './types';

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function isOnOrBefore(dateStr: string | null | undefined, cutoff: string): boolean {
  if (!dateStr) return false;
  return dateStr.slice(0, 10) <= cutoff.slice(0, 10);
}

export function formatMsTimestamp(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export interface PlacementEvaluation {
  ad_id: string;
  scope_id: string;
  scope: CaseScopeRecord;
  ad: AdRecord | null;
  deliveries: DeliveryRecord[];
  spend_usd: number;
  impressions: number;
  clicks: number;
  qualifying_outcomes: number | null;
  outcome_status: MetricStatus;
  outcome_reports: OutcomeReportRecord[];
  secondary_numerator: number | null;
  secondary_denominator: number | null;
  secondary_value_pct: number | null;
  secondary_status: MetricStatus;
  secondary_meets_limit: boolean | null;
  secondary_reports: SecondaryReportRecord[];
  primary_value: number | null;
  primary_unit: string;
  primary_status: MetricStatus;
  net_value_per_dollar: number | null;
  outcomes_per_dollar: number | null;
  effective_ad_limit: AdLimitRecord | null;
  max_allocatable_usd: number;
  ineligible_reasons: string[];
  fundable: boolean;
}

export interface ParsedQuestionConstraints {
  minConfirmedOutcomes: number | null;
  singleBlockUsd: number | null;
  perAdContributionUsd: Record<string, number>;
  perAdIncentiveUsd: Record<string, number>;
  testArmCostUsd: number | null;
  testFixedFeeUsd: number;
  requiresSingleVariableTest: boolean;
}

/**
 * Extracts explicit numeric constraints stated in the marketing request question
 * (such as minimum confirmed outcome floors, per-ad contribution tables, or single-block constraints).
 */
export function parseQuestionConstraints(request: MarketingRequest): ParsedQuestionConstraints {
  const q = request.question;

  // Minimum confirmed outcomes floor (e.g., "Require at least 9 confirmed outcomes")
  let minConfirmedOutcomes: number | null = null;
  const minMatch = q.match(/(?:at least|minimum of|require at least)\s+(\d+)\s+(?:confirmed\s+)?outcomes?/i);
  if (minMatch) {
    minConfirmedOutcomes = Number(minMatch[1]);
  }

  // Single discrete block (e.g., "We can run one more $125 block")
  let singleBlockUsd: number | null = null;
  const blockMatch = q.match(/(?:one more|single|one)\s+\$(\d+(?:\.\d+)?)\s+(?:block|package|bundle)/i);
  if (blockMatch) {
    singleBlockUsd = Number(blockMatch[1]);
  }

  // Per-ad signed contribution values (e.g., "$22 per qualifying unit for ad_09 and $25 for ad_11")
  const perAdContributionUsd: Record<string, number> = {};
  const contribRegex = /\$(\d+(?:\.\d+)?)\s*(?:per\s+[\w\s-]+?)?\s+for\s+(ad_\d+)/gi;
  let m: RegExpExecArray | null;
  while ((m = contribRegex.exec(q)) !== null) {
    perAdContributionUsd[m[2]] = Number(m[1]);
  }
  const reverseContribRegex = /(ad_\d+)[^$.]{0,45}?\$(\d+(?:\.\d+)?)\s*(?:per\s+(?:qualifying|fulfilled|retained|unit|order))/gi;
  while ((m = reverseContribRegex.exec(q)) !== null) {
    if (!(m[1] in perAdContributionUsd)) {
      perAdContributionUsd[m[1]] = Number(m[2]);
    }
  }

  const perAdIncentiveUsd: Record<string, number> = {};
  const incRegex = /(ad_\d+)[^$.]{0,40}?(?:incentive|rebate|credit|gift card)[^$.]{0,20}?\$(\d+(?:\.\d+)?)/gi;
  while ((m = incRegex.exec(q)) !== null) {
    perAdIncentiveUsd[m[1]] = Number(m[2]);
  }

  // Test arm pricing (e.g., "$40 per arm" + "$20 edit fee")
  let testArmCostUsd: number | null = null;
  const armCostMatch = q.match(/\$(\d+(?:\.\d+)?)\s*(?:per|each)\s*arm/i);
  if (armCostMatch) {
    testArmCostUsd = Number(armCostMatch[1]);
  }
  let testFixedFeeUsd = 0;
  const feeMatch = q.match(/\$(\d+(?:\.\d+)?)\s*(?:one-time|production|edit|creative|setup)\s*(?:fee|cost)/i);
  if (feeMatch) {
    testFixedFeeUsd = Number(feeMatch[1]);
  }

  const requiresSingleVariableTest = /single creative edit|isolate|what can we claim|repeat it/i.test(q);

  return {
    minConfirmedOutcomes,
    singleBlockUsd,
    perAdContributionUsd,
    perAdIncentiveUsd,
    testArmCostUsd,
    testFixedFeeUsd,
    requiresSingleVariableTest,
  };
}

/**
 * Evaluates whether a secondary percentage metric meets the client's guardrail limit (inclusive).
 */
export function checkSecondaryLimit(
  valuePct: number | null,
  operator: '<=' | '>=',
  limitPct: number
): boolean | null {
  if (valuePct === null || Number.isNaN(valuePct)) return null;
  // Use small epsilon to guard floating-point rounding at exact inclusive boundaries
  const eps = 1e-9;
  if (operator === '<=') {
    return valuePct <= limitPct + eps;
  }
  return valuePct >= limitPct - eps;
}

/**
 * Filters evidence strictly at or before the request's `as_of` cutoff date.
 */
export function filterBundleByCutoff(bundle: CaseEvidenceBundle): CaseEvidenceBundle {
  const cutoff = bundle.request.as_of;
  return {
    ...bundle,
    deliveries: bundle.deliveries.filter((d) => isOnOrBefore(d.delivery_date, cutoff)),
    outcome_reports: bundle.outcome_reports.filter((r) => isOnOrBefore(r.reported_on, cutoff)),
    secondary_reports: bundle.secondary_reports.filter((r) => isOnOrBefore(r.reported_on, cutoff)),
    ad_limits: bundle.ad_limits.filter(
      (l) => isOnOrBefore(l.reported_on, cutoff) && isOnOrBefore(l.effective_on, cutoff)
    ),
    ab_tests: bundle.ab_tests.filter((t) => isOnOrBefore(t.reported_on, cutoff)),
    video_segments: bundle.video_segments.filter((v) => isOnOrBefore(v.reported_on, cutoff)),
  };
}

function getLatestOutcomeReport(reports: OutcomeReportRecord[]): OutcomeReportRecord | null {
  if (reports.length === 0) return null;
  const sorted = [...reports].sort((a, b) => {
    const cmp = b.reported_on.localeCompare(a.reported_on);
    if (cmp !== 0) return cmp;
    // Prefer settled over pending on the same date
    const aSettled = a.count !== null ? 1 : 0;
    const bSettled = b.count !== null ? 1 : 0;
    return bSettled - aSettled;
  });
  return sorted[0];
}

function getLatestSecondaryReport(reports: SecondaryReportRecord[]): SecondaryReportRecord | null {
  if (reports.length === 0) return null;
  const sorted = [...reports].sort((a, b) => {
    const cmp = b.reported_on.localeCompare(a.reported_on);
    if (cmp !== 0) return cmp;
    const aSettled = a.numerator !== null ? 1 : 0;
    const bSettled = b.numerator !== null ? 1 : 0;
    return bSettled - aSettled;
  });
  return sorted[0];
}

function getEffectiveAdLimit(
  limits: AdLimitRecord[],
  scopeId: string,
  adId: string
): AdLimitRecord | null {
  const matching = limits.filter((l) => l.scope_id === scopeId && l.ad_id === adId);
  if (matching.length === 0) return null;
  matching.sort((a, b) => {
    const eff = b.effective_on.localeCompare(a.effective_on);
    if (eff !== 0) return eff;
    return b.reported_on.localeCompare(a.reported_on);
  });
  return matching[0];
}

/**
 * Evaluates every (ad_id, scope_id) placement present in the case's deliveries at the `as_of` cutoff.
 */
export function evaluatePlacements(rawBundle: CaseEvidenceBundle): {
  filtered: CaseEvidenceBundle;
  constraints: ParsedQuestionConstraints;
  placements: PlacementEvaluation[];
} {
  const filtered = filterBundleByCutoff(rawBundle);
  const { request, scopes, ads, deliveries, outcome_reports, secondary_reports, ad_limits } = filtered;
  const constraints = parseQuestionConstraints(request);

  const scopeMap = new Map(scopes.map((s) => [s.scope_id, s]));
  const adMap = new Map(ads.map((a) => [a.ad_id, a]));

  // Only consider client scopes belonging to this case_id (exclude peer scopes where case_id is null)
  const caseDeliveries = deliveries.filter((d) => {
    const sc = scopeMap.get(d.scope_id);
    const ad = adMap.get(d.ad_id);
    return sc && sc.case_id === request.case_id && (!ad || ad.ad_source === 'campaign');
  });

  // Group deliveries by (scope_id, ad_id)
  const groupMap = new Map<string, DeliveryRecord[]>();
  for (const d of caseDeliveries) {
    const key = `${d.scope_id}::${d.ad_id}`;
    const list = groupMap.get(key) ?? [];
    list.push(d);
    groupMap.set(key, list);
  }

  const placements: PlacementEvaluation[] = [];

  for (const [key, groupDeliveries] of groupMap.entries()) {
    const [scopeId, adId] = key.split('::');
    const scope = scopeMap.get(scopeId)!;
    const ad = adMap.get(adId) ?? null;

    const spendUsd = round2(groupDeliveries.reduce((sum, d) => sum + d.spend_usd, 0));
    const impressions = groupDeliveries.reduce((sum, d) => sum + d.impressions, 0);
    const clicks = groupDeliveries.reduce((sum, d) => sum + d.clicks, 0);

    // Aggregate latest outcome report per delivery matching request.success_event (or stage === 'outcome')
    const usedOutcomeReports: OutcomeReportRecord[] = [];
    let outcomePending = false;
    let outcomeMissing = false;
    let totalOutcomes = 0;

    for (const del of groupDeliveries) {
      let delReports = outcome_reports.filter(
        (r) => r.delivery_id === del.delivery_id && r.event === request.success_event
      );
      if (delReports.length === 0) {
        delReports = outcome_reports.filter(
          (r) => r.delivery_id === del.delivery_id && r.stage === 'outcome'
        );
      }
      const latest = getLatestOutcomeReport(delReports);
      if (!latest) {
        outcomeMissing = true;
      } else {
        usedOutcomeReports.push(latest);
        if (latest.count === null) {
          outcomePending = true;
        } else {
          totalOutcomes += latest.count;
        }
      }
    }

    let outcomeStatus: MetricStatus = 'confirmed';
    let qualifyingOutcomes: number | null = totalOutcomes;
    if (outcomePending) {
      outcomeStatus = 'pending';
      qualifyingOutcomes = null;
    } else if (outcomeMissing && usedOutcomeReports.length === 0) {
      outcomeStatus = 'unavailable';
      qualifyingOutcomes = null;
    }

    // Aggregate latest secondary report per delivery matching request.secondary_metric
    const usedSecondaryReports: SecondaryReportRecord[] = [];
    let secPending = false;
    let secMissing = false;
    let totalNum = 0;
    let totalDen = 0;

    for (const del of groupDeliveries) {
      let delSec = secondary_reports.filter(
        (r) => r.delivery_id === del.delivery_id && r.metric === request.secondary_metric
      );
      if (delSec.length === 0) {
        delSec = secondary_reports.filter((r) => r.delivery_id === del.delivery_id);
      }
      const latest = getLatestSecondaryReport(delSec);
      if (!latest) {
        secMissing = true;
      } else {
        usedSecondaryReports.push(latest);
        if (latest.numerator === null || latest.denominator === null) {
          secPending = true;
        } else {
          totalNum += latest.numerator;
          totalDen += latest.denominator;
        }
      }
    }

    let secondaryStatus: MetricStatus = 'confirmed';
    let secondaryValuePct: number | null = null;
    if (secPending) {
      secondaryStatus = 'pending';
    } else if (secMissing && usedSecondaryReports.length === 0) {
      secondaryStatus = 'unavailable';
    } else if (totalDen === 0) {
      secondaryStatus = 'unavailable';
    } else {
      secondaryValuePct = round2((totalNum / totalDen) * 100);
    }

    const secondaryMeetsLimit =
      secondaryStatus === 'confirmed'
        ? checkSecondaryLimit(secondaryValuePct, request.secondary_operator, request.secondary_limit_pct)
        : null;

    // Compute primary metric according to request.objective
    let primaryValue: number | null = null;
    let primaryUnit = 'USD';
    let primaryStatus: MetricStatus = outcomeStatus;
    let outcomesPerDollar: number | null = null;
    let netValuePerDollar: number | null = null;

    const unitContrib =
      constraints.perAdContributionUsd[adId] ??
      request.outcome_value_usd ??
      null;
    const unitIncentive =
      constraints.perAdIncentiveUsd[adId] ??
      request.incentive_cost_usd ??
      0;

    if (request.objective === 'cost_per_outcome') {
      primaryUnit = 'USD';
      if (outcomeStatus === 'confirmed' && qualifyingOutcomes !== null) {
        if (qualifyingOutcomes > 0) {
          primaryValue = round2(spendUsd / qualifyingOutcomes);
          outcomesPerDollar = qualifyingOutcomes / Math.max(spendUsd, 1e-9);
        } else {
          primaryValue = null;
          primaryStatus = 'unavailable';
          outcomesPerDollar = 0;
        }
      }
    } else if (request.objective === 'max_confirmed_outcomes') {
      primaryUnit = 'count';
      if (outcomeStatus === 'confirmed' && qualifyingOutcomes !== null) {
        primaryValue = qualifyingOutcomes;
        outcomesPerDollar = spendUsd > 0 ? qualifyingOutcomes / spendUsd : 0;
      }
    } else if (request.objective === 'net_value') {
      primaryUnit = 'USD';
      if (outcomeStatus === 'confirmed' && qualifyingOutcomes !== null) {
        const netUnit = (unitContrib ?? 0) - unitIncentive;
        primaryValue = round2(qualifyingOutcomes * netUnit - spendUsd);
        outcomesPerDollar = spendUsd > 0 ? qualifyingOutcomes / spendUsd : 0;
        netValuePerDollar = spendUsd > 0 ? primaryValue / spendUsd : null;
      }
    }

    // Eligibility & spend cap calculation
    const ineligibleReasons: string[] = [];
    if (scope.eligible !== 1) {
      ineligibleReasons.push(`Scope ${scopeId} is not eligible for rollout.`);
    }
    if (scope.max_spend_usd !== null && scope.max_spend_usd <= 0) {
      ineligibleReasons.push(`Scope ${scopeId} has a $0 spend cap.`);
    }

    const effectiveAdLimit = getEffectiveAdLimit(ad_limits, scopeId, adId);
    let maxAllocatable = request.budget_usd;
    if (scope.max_spend_usd !== null) {
      maxAllocatable = Math.min(maxAllocatable, scope.max_spend_usd);
    }
    if (effectiveAdLimit) {
      if (effectiveAdLimit.max_spend_usd !== null) {
        maxAllocatable = Math.min(maxAllocatable, effectiveAdLimit.max_spend_usd);
        if (effectiveAdLimit.max_spend_usd <= 0) {
          ineligibleReasons.push(`Ad limit ${effectiveAdLimit.limit_id} caps spend at $0: ${effectiveAdLimit.reason}`);
        }
      }
      if (effectiveAdLimit.remaining_capacity !== null) {
        if (effectiveAdLimit.remaining_capacity <= 0) {
          maxAllocatable = 0;
          ineligibleReasons.push(`Ad limit ${effectiveAdLimit.limit_id} has 0 remaining capacity.`);
        } else if (qualifyingOutcomes !== null && qualifyingOutcomes > 0 && spendUsd > 0) {
          const capSpend = round2((effectiveAdLimit.remaining_capacity * spendUsd) / qualifyingOutcomes);
          maxAllocatable = Math.min(maxAllocatable, capSpend);
        }
      }
    }

    if (outcomeStatus !== 'confirmed') {
      ineligibleReasons.push(`Primary outcome is ${outcomeStatus} at cutoff ${request.as_of}.`);
    } else if (qualifyingOutcomes === null || qualifyingOutcomes <= 0) {
      ineligibleReasons.push(`Zero confirmed qualifying outcomes (${qualifyingOutcomes ?? 0}).`);
    }

    if (secondaryStatus !== 'confirmed') {
      ineligibleReasons.push(`Secondary metric ${request.secondary_metric} is ${secondaryStatus} at cutoff.`);
    } else if (secondaryMeetsLimit !== true) {
      ineligibleReasons.push(
        `Secondary metric ${secondaryValuePct}% violates limit ${request.secondary_operator} ${request.secondary_limit_pct}%.`
      );
    }

    if (
      constraints.minConfirmedOutcomes !== null &&
      (qualifyingOutcomes === null || qualifyingOutcomes < constraints.minConfirmedOutcomes)
    ) {
      ineligibleReasons.push(
        `Confirmed outcomes (${qualifyingOutcomes ?? 0}) below required minimum of ${constraints.minConfirmedOutcomes}.`
      );
    }

    if (request.objective === 'net_value' && primaryValue !== null && primaryValue <= 0) {
      ineligibleReasons.push(`Net value (${primaryValue} USD) is non-positive.`);
    }

    if (maxAllocatable <= 0 && ineligibleReasons.length === 0) {
      ineligibleReasons.push('No spend room available.');
    }

    const fundable = ineligibleReasons.length === 0 && maxAllocatable > 0;

    placements.push({
      ad_id: adId,
      scope_id: scopeId,
      scope,
      ad,
      deliveries: groupDeliveries,
      spend_usd: spendUsd,
      impressions,
      clicks,
      qualifying_outcomes: qualifyingOutcomes,
      outcome_status: outcomeStatus,
      outcome_reports: usedOutcomeReports,
      secondary_numerator: secondaryStatus === 'confirmed' ? totalNum : null,
      secondary_denominator: secondaryStatus === 'confirmed' ? totalDen : null,
      secondary_value_pct: secondaryValuePct,
      secondary_status: secondaryStatus,
      secondary_meets_limit: secondaryMeetsLimit,
      secondary_reports: usedSecondaryReports,
      primary_value: primaryValue,
      primary_unit: primaryUnit,
      primary_status: primaryStatus,
      net_value_per_dollar: netValuePerDollar,
      outcomes_per_dollar: outcomesPerDollar,
      effective_ad_limit: effectiveAdLimit,
      max_allocatable_usd: Math.max(0, round2(maxAllocatable)),
      ineligible_reasons: ineligibleReasons,
      fundable,
    });
  }

  return { filtered, constraints, placements };
}

/**
 * Ranks fundable placements according to the client's primary objective and allocates
 * budget up to scope caps, ad caps, and total request budget without violating guardrails.
 */
export function solveAllocations(
  request: MarketingRequest,
  placements: PlacementEvaluation[],
  constraints: ParsedQuestionConstraints
): { allocations: AllocationEntry[]; unallocated_budget_usd: number } {
  const fundable = placements.filter((p) => p.fundable);
  if (fundable.length === 0 || request.budget_usd <= 0) {
    return { allocations: [], unallocated_budget_usd: round2(request.budget_usd) };
  }

  // Sort fundable placements best-first by objective
  const ranked = [...fundable].sort((a, b) => {
    if (request.objective === 'cost_per_outcome') {
      const av = a.primary_value ?? Number.POSITIVE_INFINITY;
      const bv = b.primary_value ?? Number.POSITIVE_INFINITY;
      if (Math.abs(av - bv) > 1e-6) return av - bv; // lower CPO first
    } else if (request.objective === 'max_confirmed_outcomes') {
      const ar = a.outcomes_per_dollar ?? 0;
      const br = b.outcomes_per_dollar ?? 0;
      if (Math.abs(br - ar) > 1e-6) return br - ar; // higher outcomes per dollar first
    } else if (request.objective === 'net_value') {
      const an = a.net_value_per_dollar ?? Number.NEGATIVE_INFINITY;
      const bn = b.net_value_per_dollar ?? Number.NEGATIVE_INFINITY;
      if (Math.abs(bn - an) > 1e-6) return bn - an; // higher net value per dollar first
    }
    // Deterministic tie-breaker: safer secondary margin, then higher confirmed outcomes, then ad_id
    const aMargin =
      a.secondary_value_pct !== null
        ? request.secondary_operator === '<='
          ? request.secondary_limit_pct - a.secondary_value_pct
          : a.secondary_value_pct - request.secondary_limit_pct
        : 0;
    const bMargin =
      b.secondary_value_pct !== null
        ? request.secondary_operator === '<='
          ? request.secondary_limit_pct - b.secondary_value_pct
          : b.secondary_value_pct - request.secondary_limit_pct
        : 0;
    if (Math.abs(bMargin - aMargin) > 1e-6) return bMargin - aMargin;
    return (b.qualifying_outcomes ?? 0) - (a.qualifying_outcomes ?? 0);
  });

  // Discrete single-block optimization if specified (e.g., "one more $125 block")
  if (constraints.singleBlockUsd !== null && constraints.singleBlockUsd <= request.budget_usd) {
    const eligibleForBlock = ranked.filter((p) => p.max_allocatable_usd >= constraints.singleBlockUsd!);
    if (eligibleForBlock.length > 0) {
      const best = eligibleForBlock[0];
      const alloc = round2(constraints.singleBlockUsd);
      return {
        allocations: [
          {
            ad_variant_id: best.ad_id,
            scope: { scope_id: best.scope_id },
            allocation_usd: alloc,
          },
        ],
        unallocated_budget_usd: round2(request.budget_usd - alloc),
      };
    }
  }

  // Track remaining room per scope so two ads in the same scope never exceed scope.max_spend_usd
  const scopeRemaining = new Map<string, number>();
  for (const p of ranked) {
    if (!scopeRemaining.has(p.scope_id)) {
      scopeRemaining.set(
        p.scope_id,
        p.scope.max_spend_usd !== null ? p.scope.max_spend_usd : request.budget_usd
      );
    }
  }

  let budgetLeft = round2(request.budget_usd);
  const allocations: AllocationEntry[] = [];

  for (const p of ranked) {
    if (budgetLeft <= 0) break;
    const scRoom = scopeRemaining.get(p.scope_id) ?? budgetLeft;
    if (scRoom <= 0) continue;

    const grant = round2(Math.min(budgetLeft, scRoom, p.max_allocatable_usd));
    if (grant <= 0) continue;

    allocations.push({
      ad_variant_id: p.ad_id,
      scope: { scope_id: p.scope_id },
      allocation_usd: grant,
    });
    budgetLeft = round2(budgetLeft - grant);
    scopeRemaining.set(p.scope_id, round2(scRoom - grant));
  }

  return {
    allocations,
    unallocated_budget_usd: Math.max(0, round2(budgetLeft)),
  };
}

export interface AnalyzedAbTestSummary {
  comparison_id: string;
  arms: Array<{
    arm_id: string;
    ad_ids: string[];
    delivery_ids: string[];
    spend_usd: number;
    qualifying_outcomes: number | null;
    cost_per_outcome: number | null;
    secondary_value_pct: number | null;
    secondary_meets_limit: boolean | null;
    secondary_status: MetricStatus;
    changed_element: string;
  }>;
  held_fixed: string;
  is_confounded: boolean;
  entry: ComparisonEntry;
}

/**
 * Analyzes completed A/B comparisons visible at cutoff, pooling multi-delivery arms and
 * detecting multi-variable confounding.
 */
export function analyzeAbTests(filtered: CaseEvidenceBundle): AnalyzedAbTestSummary[] {
  const { request, ab_tests, deliveries, outcome_reports, secondary_reports } = filtered;
  if (ab_tests.length === 0) return [];

  const deliveryMap = new Map(deliveries.map((d) => [d.delivery_id, d]));
  const byComp = new Map<string, AbTestRecord[]>();
  for (const t of ab_tests) {
    const arr = byComp.get(t.comparison_id) ?? [];
    arr.push(t);
    byComp.set(t.comparison_id, arr);
  }

  const results: AnalyzedAbTestSummary[] = [];

  for (const [compId, rows] of byComp.entries()) {
    const byArm = new Map<string, AbTestRecord[]>();
    for (const r of rows) {
      const arr = byArm.get(r.arm_id) ?? [];
      arr.push(r);
      byArm.set(r.arm_id, arr);
    }

    const armsSummary: AnalyzedAbTestSummary['arms'] = [];
    const variedTexts: string[] = [];

    for (const [armId, armRows] of [...byArm.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const deliveryIds = armRows.map((r) => r.delivery_id);
      const armDeliveries = deliveryIds
        .map((id) => deliveryMap.get(id))
        .filter((d): d is DeliveryRecord => Boolean(d));
      const adIds = [...new Set(armDeliveries.map((d) => d.ad_id))];
      const spendUsd = round2(armDeliveries.reduce((s, d) => s + d.spend_usd, 0));

      let pendingOut = false;
      let totalOut = 0;
      let hasOut = false;
      for (const delId of deliveryIds) {
        let rep = outcome_reports.filter((o) => o.delivery_id === delId && o.event === request.success_event);
        if (rep.length === 0) {
          rep = outcome_reports.filter((o) => o.delivery_id === delId && o.stage === 'outcome');
        }
        const latest = getLatestOutcomeReport(rep);
        if (latest) {
          hasOut = true;
          if (latest.count === null) pendingOut = true;
          else totalOut += latest.count;
        }
      }

      let pendingSec = false;
      let totalNum = 0;
      let totalDen = 0;
      let hasSec = false;
      for (const delId of deliveryIds) {
        let rep = secondary_reports.filter((s) => s.delivery_id === delId && s.metric === request.secondary_metric);
        if (rep.length === 0) {
          rep = secondary_reports.filter((s) => s.delivery_id === delId);
        }
        const latest = getLatestSecondaryReport(rep);
        if (latest) {
          hasSec = true;
          if (latest.numerator === null || latest.denominator === null) pendingSec = true;
          else {
            totalNum += latest.numerator;
            totalDen += latest.denominator;
          }
        }
      }

      const qualOut = pendingOut || !hasOut ? null : totalOut;
      const cpo = qualOut !== null && qualOut > 0 ? round2(spendUsd / qualOut) : null;
      const secStatus: MetricStatus = pendingSec
        ? 'pending'
        : !hasSec || totalDen === 0
          ? 'unavailable'
          : 'confirmed';
      const secVal = secStatus === 'confirmed' ? round2((totalNum / totalDen) * 100) : null;
      const meets =
        secStatus === 'confirmed'
          ? checkSecondaryLimit(secVal, request.secondary_operator, request.secondary_limit_pct)
          : null;

      const changed = armRows[0]?.changed_element ?? '';
      if (changed) variedTexts.push(changed);

      armsSummary.push({
        arm_id: armId,
        ad_ids: adIds,
        delivery_ids: deliveryIds,
        spend_usd: spendUsd,
        qualifying_outcomes: qualOut,
        cost_per_outcome: cpo,
        secondary_value_pct: secVal,
        secondary_meets_limit: meets,
        secondary_status: secStatus,
        changed_element: changed,
      });
    }

    const combinedChanged = variedTexts.join(' ');
    const isConfounded =
      /(?:both|also changed|as well as|multiple|at the same time|and changed the|plus a different)/i.test(
        combinedChanged
      );

    const findingParts = armsSummary.map((arm) => {
      const cpoPart =
        arm.qualifying_outcomes !== null
          ? `$${arm.spend_usd} spend / ${arm.qualifying_outcomes} outcomes (${arm.cost_per_outcome !== null ? `$${arm.cost_per_outcome}/outcome` : 'n/a'})`
          : `$${arm.spend_usd} spend (outcomes pending)`;
      const secPart =
        arm.secondary_status === 'confirmed'
          ? `${request.secondary_metric} ${arm.secondary_value_pct}% (${arm.secondary_meets_limit ? 'passes' : 'fails'} ${request.secondary_operator} ${request.secondary_limit_pct}%)`
          : `${request.secondary_metric} ${arm.secondary_status}`;
      return `${arm.arm_id} (${arm.ad_ids.join(', ')}): ${cpoPart}; ${secPart}`;
    });

    if (isConfounded) {
      findingParts.push(
        'Multiple variables changed between arms; treat results as a full-ad comparison rather than crediting one isolated edit.'
      );
    }

    const heldFixedRaw = rows[0]?.held_fixed ?? 'audience, placement, dates, spend';
    const entry: ComparisonEntry = {
      status: 'analyzed',
      comparison_id: compId,
      arms: armsSummary.map((a) => a.arm_id),
      varied: [rows[rows.length - 1]?.changed_element || 'creative variant'],
      held_fixed: [heldFixedRaw],
      finding: findingParts.join(' | '),
    };

    results.push({
      comparison_id: compId,
      arms: armsSummary,
      held_fixed: heldFixedRaw,
      is_confounded: isConfounded,
      entry,
    });
  }

  return results;
}

export interface VideoSegmentInsight {
  segment_report_id: string;
  delivery_id: string;
  ad_id: string;
  timestamp_window: string;
  retention_pct: number;
  cta_clicks: number | null;
  cta_rate_pct: number | null;
}

export function analyzeVideoSegments(filtered: CaseEvidenceBundle): VideoSegmentInsight[] {
  const deliveryMap = new Map(filtered.deliveries.map((d) => [d.delivery_id, d]));
  return filtered.video_segments
    .map((seg: VideoSegmentMetricRecord) => {
      const del = deliveryMap.get(seg.delivery_id);
      const retention =
        seg.playbacks_at_start > 0 ? round2((seg.playbacks_at_end / seg.playbacks_at_start) * 100) : 0;
      const ctaRate =
        seg.cta_clicks !== null && seg.playbacks_at_start > 0
          ? round2((seg.cta_clicks / seg.playbacks_at_start) * 100)
          : null;
      return {
        segment_report_id: seg.segment_report_id,
        delivery_id: seg.delivery_id,
        ad_id: del?.ad_id ?? 'unknown',
        timestamp_window: `${formatMsTimestamp(seg.segment_start_ms)}–${formatMsTimestamp(seg.segment_end_ms)}`,
        retention_pct: retention,
        cta_clicks: seg.cta_clicks,
        cta_rate_pct: ctaRate,
      };
    })
    .sort((a, b) => (b.cta_rate_pct ?? -1) - (a.cta_rate_pct ?? -1));
}

/**
 * Produces a complete, schema-valid baseline campaign plan strictly grounded in SQLite evidence.
 * Used both as a deterministic tool & verification reference for the Gemini multimodal agent.
 */
export function buildDeterministicPlan(rawBundle: CaseEvidenceBundle): {
  plan: OutputRow;
  placements: PlacementEvaluation[];
  abSummaries: AnalyzedAbTestSummary[];
  videoInsights: VideoSegmentInsight[];
  constraints: ParsedQuestionConstraints;
} {
  const { filtered, constraints, placements } = evaluatePlacements(rawBundle);
  const { request } = filtered;
  const { allocations, unallocated_budget_usd } = solveAllocations(request, placements, constraints);
  const abSummaries = analyzeAbTests(filtered);
  const videoInsights = analyzeVideoSegments(filtered);

  const decision_metrics: DecisionMetricEntry[] = placements.map((p) => ({
    ad_variant_id: p.ad_id,
    scope: { scope_id: p.scope_id },
    spend_usd: p.spend_usd,
    qualifying_outcomes: p.qualifying_outcomes,
    primary: {
      name: request.objective,
      value: p.primary_value,
      unit: p.primary_unit,
      status: p.primary_status,
    },
    secondary: {
      name: request.secondary_metric,
      value: p.secondary_value_pct,
      unit: 'percent',
      status: p.secondary_status,
      operator: request.secondary_operator,
      limit: request.secondary_limit_pct,
      meets_limit: p.secondary_meets_limit,
    },
  }));

  const comparisons: ComparisonEntry[] = abSummaries.map((s) => s.entry);
  const creative_recommendations: CreativeRecommendationEntry[] = [];

  // Recommend video opening cut if a later segment outperforms the opening segment on CTA rate
  const byDelivery = new Map<string, VideoSegmentInsight[]>();
  for (const v of videoInsights) {
    const arr = byDelivery.get(v.delivery_id) ?? [];
    arr.push(v);
    byDelivery.set(v.delivery_id, arr);
  }
  for (const [, segs] of byDelivery.entries()) {
    const sortedByTime = [...segs].sort((a, b) => a.timestamp_window.localeCompare(b.timestamp_window));
    const opening = sortedByTime[0];
    const bestCta = [...segs].sort((a, b) => (b.cta_rate_pct ?? -1) - (a.cta_rate_pct ?? -1))[0];
    if (
      opening &&
      bestCta &&
      bestCta.segment_report_id !== opening.segment_report_id &&
      (bestCta.cta_rate_pct ?? 0) > (opening.cta_rate_pct ?? 0) * 1.35
    ) {
      creative_recommendations.push({
        ad_variant_id: bestCta.ad_id,
        element: 'video opening',
        proposed_change: `Test moving the high-intent scene from ${bestCta.timestamp_window} (${bestCta.cta_rate_pct}% CTA rate) to the opening 00:00–00:03 window to capture viewers before drop-off.`,
        reference: bestCta.timestamp_window,
      });
    }
  }

  // Propose follow-up A/B test if unallocated budget exists or a test is confounded / pending
  const hasPending = placements.some(
    (p) => p.outcome_status === 'pending' || p.secondary_status === 'pending'
  );
  const hasConfounded = abSummaries.some((a) => a.is_confounded);

  if (creative_recommendations.length > 0 || hasConfounded || (unallocated_budget_usd > 0 && hasPending)) {
    const proposed: ComparisonEntry = {
      status: 'proposed',
      comparison_id: null,
      arms:
        creative_recommendations.length > 0
          ? ['current opening', `edited opening (${creative_recommendations[0].reference})`]
          : ['current control creative', 'isolated single-variable variant'],
      varied: [creative_recommendations.length > 0 ? 'opening scene timing' : 'single creative element'],
      held_fixed: ['eligible audience', 'placement', 'offer', 'equal arm spend'],
      decision_rule: `Switch or allocate remaining budget if primary objective (${request.objective}) improves and ${request.secondary_metric} stays ${request.secondary_operator} ${request.secondary_limit_pct}% once both arms settle.`,
    };

    if (constraints.testArmCostUsd !== null) {
      const est = round2(constraints.testArmCostUsd * 2 + constraints.testFixedFeeUsd);
      proposed.estimated_cost_usd = est;
      proposed.available_for_test_usd = unallocated_budget_usd;
      proposed.fits_budget = est <= unallocated_budget_usd;
    }
    comparisons.push(proposed);
  }

  // Build concise, grounded evidence_refs
  const evidence_refs: EvidenceRefEntry[] = [
    {
      source_id: request.case_id,
      detail: `Objective ${request.objective} on ${request.success_event}; budget $${request.budget_usd}; cutoff ${request.as_of}; guardrail ${request.secondary_metric} ${request.secondary_operator} ${request.secondary_limit_pct}%.`,
    },
  ];

  for (const sc of filtered.scopes.filter((s) => s.case_id === request.case_id)) {
    evidence_refs.push({
      source_id: sc.scope_id,
      detail: `${sc.eligible === 1 ? 'Eligible' : 'Ineligible'} scope in ${sc.region || sc.country} (${sc.platform}/${sc.channel}); spend cap ${sc.max_spend_usd !== null ? `$${sc.max_spend_usd}` : 'none'}.`,
    });
  }

  for (const p of placements) {
    for (const r of p.outcome_reports) {
      evidence_refs.push({
        source_id: r.report_id,
        detail: `${p.ad_id} in ${p.scope_id}: ${r.event} = ${r.count === null ? `pending (settles ${r.settles_on})` : r.count}.`,
      });
    }
    for (const r of p.secondary_reports) {
      evidence_refs.push({
        source_id: r.report_id,
        detail: `${p.ad_id} in ${p.scope_id}: ${r.metric} = ${r.numerator === null ? `pending (settles ${r.settles_on})` : `${r.numerator}/${r.denominator}`}.`,
      });
    }
    if (p.effective_ad_limit) {
      evidence_refs.push({
        source_id: p.effective_ad_limit.limit_id,
        detail: `${p.effective_ad_limit.reason} (max_spend_usd=${p.effective_ad_limit.max_spend_usd ?? 'none'}, remaining_capacity=${p.effective_ad_limit.remaining_capacity ?? 'none'}).`,
      });
    }
  }

  for (const ab of abSummaries) {
    evidence_refs.push({
      source_id: ab.comparison_id,
      detail: `Completed A/B test comparing ${ab.arms.map((a) => a.arm_id).join(' vs ')}.`,
    });
  }

  for (const seg of videoInsights.slice(0, 3)) {
    evidence_refs.push({
      source_id: seg.segment_report_id,
      detail: `${seg.ad_id} window ${seg.timestamp_window}: retention ${seg.retention_pct}%, CTA clicks ${seg.cta_clicks ?? 'n/a'}.`,
    });
  }

  const fundedSummary =
    allocations.length > 0
      ? allocations
          .map((a) => `${a.ad_variant_id} in ${a.scope.scope_id} ($${a.allocation_usd})`)
          .join(', ')
      : 'No placements funded';

  const rationale =
    allocations.length > 0
      ? `Funded ${fundedSummary} based on confirmed ${request.as_of} evidence meeting ${request.secondary_metric} ${request.secondary_operator} ${request.secondary_limit_pct}%. Left $${unallocated_budget_usd} unallocated where remaining placements were capped, pending, ineligible, or violated guardrails.`
      : `Left full $${unallocated_budget_usd} budget unallocated because no eligible placement had confirmed outcomes meeting ${request.secondary_metric} ${request.secondary_operator} ${request.secondary_limit_pct}% by ${request.as_of}.`;

  return {
    plan: {
      case_id: request.case_id,
      allocations,
      unallocated_budget_usd,
      decision_metrics,
      creative_recommendations,
      comparisons,
      evidence_refs,
      rationale,
    },
    placements,
    abSummaries,
    videoInsights,
    constraints,
  };
}
