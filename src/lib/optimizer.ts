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
  projected_outcomes: number | null;
  unit_contribution_usd: number | null;
  effective_ad_limit: AdLimitRecord | null;
  max_allocatable_usd: number;
  ineligible_reasons: string[];
  fundable: boolean;
}

export interface ParsedQuestionConstraints {
  minConfirmedOutcomes: number | null;
  singleBlockUsd: number | null;
  indivisibleSingleBlock: boolean;
  fullBudgetAlternatives: boolean;
  perAdContributionUsd: Record<string, number>;
  perAdIncentiveUsd: Record<string, number>;
  testArmCostUsd: number | null;
  testFixedFeeUsd: number;
  requiresSingleVariableTest: boolean;
  disappointingLaunchTargetAd: string | null;
  asksForTestDesign: boolean;
  asksForPeerInspiration: boolean;
  asksForVideoOpeningEdit: boolean;
  referenceDeliveryId: string | null;
}

/**
 * Extracts explicit numeric and structural constraints stated in the marketing request question
 * (minimum confirmed outcome floors, per-ad contribution tables, single-block / indivisible rules,
 * full-budget alternatives, test pricing, peer benchmarks, and disappointing-launch rules).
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

  const indivisibleSingleBlock =
    /no partial blocks?|no partial placement|book at most one complete block|signed indivisible booking/i.test(q);
  const fullBudgetAlternatives =
    /full-budget alternatives|use at most one and leave the budget unallocated if neither offers positive net value/i.test(
      q
    );

  // Per-ad signed contribution values (e.g., "$22 per qualifying unit for ad_09 and $25 for ad_11")
  const perAdContributionUsd: Record<string, number> = {};
  const contribRegex = /\$(\d+(?:\.\d+)?)\s*(?:per\s+[\w\s-]+?)?\s+for\s+(ad_\d+)/gi;
  let m: RegExpExecArray | null;
  while ((m = contribRegex.exec(q)) !== null) {
    perAdContributionUsd[m[2]] = Number(m[1]);
  }
  const reverseContribRegex =
    /(ad_\d+)[^$.]{0,45}?\$(\d+(?:\.\d+)?)\s*(?:per\s+(?:qualifying|fulfilled|retained|unit|order))/gi;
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

  // Test arm pricing (e.g., "$40 per arm", "$24 of media per arm", "$25 of media for each arm")
  let testArmCostUsd: number | null = null;
  const armCostMatch = q.match(
    /\$(\d+(?:\.\d+)?)\s*(?:of\s+media\s+)?(?:per|for\s+each|each)\s*arm/i
  );
  if (armCostMatch) {
    testArmCostUsd = Number(armCostMatch[1]);
  }
  let testFixedFeeUsd = 0;
  const feeMatch = q.match(
    /\$(\d+(?:\.\d+)?)\s*(?:one-time|production|edit|creative|setup|readout)\s*(?:fee|cost|charge)?/i
  );
  if (feeMatch) {
    testFixedFeeUsd = Number(feeMatch[1]);
  }

  const requiresSingleVariableTest =
    /single creative edit|isolate|what can we claim|repeat it|clean comparison|propose one follow-up a\/b test/i.test(
      q
    );

  const disMatch = q.match(
    /recommend a follow-up creative test for (ad_\d+) only if the current cohort has a settled count of zero/i
  );
  const disappointingLaunchTargetAd = disMatch ? disMatch[1] : null;

  const asksForTestDesign =
    /\b(design a test|propose[^.]{0,35}test|draft a[^.]{0,35}test|sketch[^.]{0,35}test|recommend[^.]{0,35}(?:a\/b test|test)|price the[^.]{0,35}experiment|reserve an experiment|separate test slot|assess a separate test|contrasting pair|controlled test|clean comparison)\b/i.test(
      q
    );

  const asksForPeerInspiration =
    /\b(engagement target for the next creative test|borrow that angle|peer creative|peer performance|suggest one idea from the peer)\b/i.test(
      q
    );

  const asksForVideoOpeningEdit =
    /\b(video segment report|cta clicks per 100 playbacks|bring into the opening|opening edit|keep in a shorter version)\b/i.test(
      q
    );

  const refDelMatch = q.match(/\b(delivery_\d+)\b/i);
  const referenceDeliveryId = refDelMatch ? refDelMatch[1] : null;

  return {
    minConfirmedOutcomes,
    singleBlockUsd,
    indivisibleSingleBlock,
    fullBudgetAlternatives,
    perAdContributionUsd,
    perAdIncentiveUsd,
    testArmCostUsd,
    testFixedFeeUsd,
    requiresSingleVariableTest,
    disappointingLaunchTargetAd,
    asksForTestDesign,
    asksForPeerInspiration,
    asksForVideoOpeningEdit,
    referenceDeliveryId,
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

    // Resolve effective ad limit early so signed finance/block notes inform primary metrics
    const effectiveAdLimit = getEffectiveAdLimit(ad_limits, scopeId, adId);
    let limitSignedContrib: number | null = null;
    if (effectiveAdLimit?.reason) {
      const cMatch = effectiveAdLimit.reason.match(
        /contribution is \$(\d+(?:\.\d+)?)\s*per\s+qualifying/i
      );
      if (cMatch) {
        limitSignedContrib = Number(cMatch[1]);
      }
    }

    // Compute primary metric according to request.objective
    let primaryValue: number | null = null;
    let primaryUnit = 'USD';
    let primaryStatus: MetricStatus = outcomeStatus;
    let outcomesPerDollar: number | null = null;
    let netValuePerDollar: number | null = null;
    let projectedOutcomes: number | null = null;

    const unitContrib =
      limitSignedContrib ??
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
        outcomesPerDollar = spendUsd > 0 ? qualifyingOutcomes / spendUsd : 0;
        if (
          constraints.indivisibleSingleBlock &&
          effectiveAdLimit?.max_spend_usd != null &&
          spendUsd > 0
        ) {
          projectedOutcomes = Math.floor((effectiveAdLimit.max_spend_usd / spendUsd) * qualifyingOutcomes);
          primaryValue = projectedOutcomes;
        } else {
          primaryValue = qualifyingOutcomes;
        }
      }
    } else if (request.objective === 'net_value') {
      primaryUnit = 'USD';
      if (outcomeStatus === 'confirmed' && qualifyingOutcomes !== null) {
        const netUnit = (unitContrib ?? 0) - unitIncentive;
        outcomesPerDollar = spendUsd > 0 ? qualifyingOutcomes / spendUsd : 0;
        if (
          (constraints.fullBudgetAlternatives || limitSignedContrib !== null) &&
          spendUsd > 0
        ) {
          const reservationUsd = effectiveAdLimit?.max_spend_usd ?? request.budget_usd;
          projectedOutcomes = Math.floor(reservationUsd * (qualifyingOutcomes / spendUsd));
          primaryValue = round2(projectedOutcomes * netUnit - reservationUsd);
          netValuePerDollar = reservationUsd > 0 ? primaryValue / reservationUsd : null;
        } else {
          primaryValue = round2(qualifyingOutcomes * netUnit - spendUsd);
          netValuePerDollar = spendUsd > 0 ? primaryValue / spendUsd : null;
        }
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

    if (
      constraints.indivisibleSingleBlock &&
      effectiveAdLimit?.max_spend_usd != null &&
      effectiveAdLimit.max_spend_usd > request.budget_usd
    ) {
      ineligibleReasons.push(
        `Signed indivisible block price ($${effectiveAdLimit.max_spend_usd}) exceeds available budget ($${request.budget_usd}).`
      );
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
      projected_outcomes: projectedOutcomes,
      unit_contribution_usd: unitContrib,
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
    if (constraints.indivisibleSingleBlock) {
      const ap = a.projected_outcomes ?? a.primary_value ?? 0;
      const bp = b.projected_outcomes ?? b.primary_value ?? 0;
      if (Math.abs(bp - ap) > 1e-6) return bp - ap; // higher projected whole outcomes first
    } else if (constraints.fullBudgetAlternatives) {
      const an = a.primary_value ?? Number.NEGATIVE_INFINITY;
      const bn = b.primary_value ?? Number.NEGATIVE_INFINITY;
      if (Math.abs(bn - an) > 1e-6) return bn - an; // higher total net value first
    } else if (request.objective === 'cost_per_outcome') {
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

  // Indivisible single-block booking ("Book at most one complete block at its signed amount. No partial blocks.")
  if (constraints.indivisibleSingleBlock) {
    const validBlocks = ranked.filter((p) => {
      const quoted = p.effective_ad_limit?.max_spend_usd ?? p.max_allocatable_usd;
      return quoted > 0 && quoted <= request.budget_usd + 1e-6;
    });
    if (validBlocks.length > 0) {
      const best = validBlocks[0];
      const alloc = round2(best.effective_ad_limit?.max_spend_usd ?? best.max_allocatable_usd);
      return {
        allocations: [
          {
            ad_variant_id: best.ad_id,
            scope: { scope_id: best.scope_id },
            allocation_usd: alloc,
          },
        ],
        unallocated_budget_usd: Math.max(0, round2(request.budget_usd - alloc)),
      };
    }
    return { allocations: [], unallocated_budget_usd: round2(request.budget_usd) };
  }

  // Full-budget mutually exclusive alternatives ("Use at most one and leave the budget unallocated if neither offers positive net value")
  if (constraints.fullBudgetAlternatives) {
    const positiveAlts = ranked.filter(
      (p) => (p.primary_value ?? 0) > 0 && p.max_allocatable_usd > 0
    );
    if (positiveAlts.length > 0) {
      const best = positiveAlts[0];
      const alloc = round2(Math.min(request.budget_usd, best.max_allocatable_usd));
      return {
        allocations: [
          {
            ad_variant_id: best.ad_id,
            scope: { scope_id: best.scope_id },
            allocation_usd: alloc,
          },
        ],
        unallocated_budget_usd: Math.max(0, round2(request.budget_usd - alloc)),
      };
    }
    return { allocations: [], unallocated_budget_usd: round2(request.budget_usd) };
  }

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
    const adLookup = new Map(filtered.ads.map((a) => [a.ad_id, a]));
    const armCtas = new Set(
      armsSummary
        .flatMap((arm) => arm.ad_ids.map((id) => (adLookup.get(id)?.cta ?? '').trim().toLowerCase()))
        .filter((s) => s.length > 0)
    );
    const armCopies = new Set(
      armsSummary
        .flatMap((arm) => arm.ad_ids.map((id) => (adLookup.get(id)?.ad_copy ?? '').trim()))
        .filter((s) => s.length > 0)
    );
    const armMedia = new Set(
      armsSummary
        .flatMap((arm) => arm.ad_ids.map((id) => (adLookup.get(id)?.media_path ?? '').trim()))
        .filter((s) => s.length > 0)
    );
    const distinctChanges =
      (armCopies.size > 1 ? 1 : 0) + (armCtas.size > 1 ? 1 : 0) + (armMedia.size > 1 ? 1 : 0);

    const isConfounded =
      distinctChanges >= 2 ||
      /(?:both|also changed|as well as|multiple|at the same time|and changed the|plus a different|cta changed from|button changed|also reports a cta|cta difference|different cta)/i.test(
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

export interface TestFeasibilitySummary {
  arm_cost_usd: number | null;
  setup_fee_usd: number;
  estimated_cost_usd: number | null;
  available_for_test_usd: number;
  fits_budget: boolean | null;
  start_date: string | null;
  delivery_days: number | null;
  review_days: number | null;
  result_date: string | null;
  deadline: string | null;
  fits_deadline: boolean | null;
  note_source_id: string | null;
}

const MONTH_MAP: Record<string, string> = {
  january: '01',
  february: '02',
  march: '03',
  april: '04',
  may: '05',
  june: '06',
  july: '07',
  august: '08',
  september: '09',
  october: '10',
  november: '11',
  december: '12',
};

function parseDateFromText(text: string, refYear: string): string | null {
  const iso = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const named = text.match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,?\s*(20\d{2}))?\b/i
  );
  if (named) {
    const mm = MONTH_MAP[named[1].toLowerCase()];
    const dd = String(Number(named[2])).padStart(2, '0');
    const yyyy = named[3] || refYear;
    return `${yyyy}-${mm}-${dd}`;
  }
  return null;
}

function addCalendarDays(isoDate: string, days: number): string {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function wordToNumber(token: string): number {
  const map: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
  };
  return map[token.toLowerCase()] ?? Number(token);
}

/**
 * Extracts exact test cost & settlement-deadline math from signed ad_limits production notes
 * and the marketing request question.
 */
export function parseTestFeasibility(
  filtered: CaseEvidenceBundle,
  constraints: ParsedQuestionConstraints,
  unallocatedUsd: number
): TestFeasibilitySummary | null {
  const refYear = filtered.request.as_of.slice(0, 4);
  const prodLimit = filtered.ad_limits.find((l) =>
    /per arm|for each arm|delivery days|review days|media floor|setup charge/i.test(l.reason ?? '')
  );
  const noteText = prodLimit?.reason ?? '';
  const combined = `${noteText} ${filtered.request.question}`;

  let armCost = constraints.testArmCostUsd;
  let setupFee = constraints.testFixedFeeUsd;

  if (noteText) {
    const noteArm = noteText.match(
      /\$(\d+(?:\.\d+)?)\s*(?:of\s+media\s+)?(?:per|for\s+each|each)\s*arm/i
    );
    if (noteArm) armCost = Number(noteArm[1]);
    if (/no setup charge|zero setup/i.test(noteText)) {
      setupFee = 0;
    } else {
      const noteSetup = noteText.match(
        /(?:setup|readout|production|edit)\s*(?:is|fee|cost|charge)?\s*\$(\d+(?:\.\d+)?)/i
      );
      if (noteSetup) setupFee = Number(noteSetup[1]);
    }
  }

  let startDate: string | null = null;
  let deliveryDays: number | null = null;
  let reviewDays: number | null = null;
  let resultDate: string | null = null;
  let fitsDeadline: boolean | null = null;

  if (noteText) {
    const startClause = noteText.match(
      /(?:begins|slot is|starts?|opens?)\s+([A-Za-z0-9,-]+(?:\s+\d{1,2})?(?:,?\s*20\d{2})?)/i
    );
    if (startClause) {
      startDate = parseDateFromText(startClause[1], refYear);
    }
    const needMatch = noteText.match(/(?:takes|book)\s+(\d+)\s+(?:unique|distinct)\s+eligible/i);
    const dailyMatch = noteText.match(/(?:assign|room to assign)\s+(\d+)\s+per\s+arm\s+(?:per|each)\s+day/i);
    if (needMatch && dailyMatch) {
      const needed = Number(needMatch[1]);
      const perDay = Number(dailyMatch[1]);
      if (perDay > 0) deliveryDays = Math.ceil(needed / perDay);
    }
    const revMatch = noteText.match(/allow\s+(\d+|one|two|three|four|five|six|seven)\s+days?\s+after\s+delivery/i);
    if (revMatch) {
      reviewDays = wordToNumber(revMatch[1]);
    }
  }

  // Deadline from question or request.decision_deadline
  let deadline: string | null = filtered.request.decision_deadline || null;
  const qByDate = filtered.request.question.match(
    /(?:settle by|review date|by)\s+((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:,?\s*20\d{2})?|20\d{2}-\d{2}-\d{2})/i
  );
  if (qByDate) {
    const parsedQDate = parseDateFromText(qByDate[1], refYear);
    if (parsedQDate) deadline = parsedQDate;
  }

  if (startDate && deliveryDays !== null && reviewDays !== null) {
    resultDate = addCalendarDays(startDate, deliveryDays + reviewDays);
    if (deadline) {
      fitsDeadline = resultDate <= deadline;
    }
  }

  const estimatedCost = armCost !== null ? round2(armCost * 2 + setupFee) : null;
  const fitsBudget = estimatedCost !== null ? estimatedCost <= unallocatedUsd + 1e-6 : null;

  if (estimatedCost === null && resultDate === null && !/per arm|experiment|separate test slot/i.test(combined)) {
    return null;
  }

  return {
    arm_cost_usd: armCost,
    setup_fee_usd: setupFee,
    estimated_cost_usd: estimatedCost,
    available_for_test_usd: unallocatedUsd,
    fits_budget: fitsBudget,
    start_date: startDate,
    delivery_days: deliveryDays,
    review_days: reviewDays,
    result_date: resultDate,
    deadline,
    fits_deadline: fitsDeadline,
    note_source_id: prodLimit?.limit_id ?? null,
  };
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
  testFeasibility: TestFeasibilitySummary | null;
  disappointingLaunchStatus: 'settled_zero' | 'pending' | null;
} {
  const { filtered, constraints, placements } = evaluatePlacements(rawBundle);
  const { request } = filtered;
  const { allocations, unallocated_budget_usd } = solveAllocations(request, placements, constraints);
  const abSummaries = analyzeAbTests(filtered);
  const videoInsights = analyzeVideoSegments(filtered);
  const testFeasibility = parseTestFeasibility(filtered, constraints, unallocated_budget_usd);

  // Check disappointing-launch settled-zero vs pending status
  let disappointingLaunchStatus: 'settled_zero' | 'pending' | null = null;
  if (constraints.disappointingLaunchTargetAd) {
    const targetPlacements = placements.filter(
      (p) => p.ad_id === constraints.disappointingLaunchTargetAd
    );
    if (
      targetPlacements.some(
        (p) => p.outcome_status === 'confirmed' && p.qualifying_outcomes === 0
      )
    ) {
      disappointingLaunchStatus = 'settled_zero';
    } else if (targetPlacements.some((p) => p.outcome_status === 'pending')) {
      disappointingLaunchStatus = 'pending';
    }
  }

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

  // Determine whether a clean follow-up A/B test should be proposed
  const hasConfounded = abSummaries.some((a) => a.is_confounded);
  const shouldProposeFollowUp =
    disappointingLaunchStatus === 'settled_zero' ||
    (disappointingLaunchStatus !== 'pending' &&
      (creative_recommendations.length > 0 ||
        hasConfounded ||
        testFeasibility !== null ||
        constraints.requiresSingleVariableTest ||
        constraints.asksForTestDesign ||
        constraints.asksForPeerInspiration ||
        (constraints.asksForVideoOpeningEdit && videoInsights.length > 0)));

  if (shouldProposeFollowUp) {
    const leadAd =
      constraints.disappointingLaunchTargetAd ??
      allocations[0]?.ad_variant_id ??
      placements[0]?.ad_id ??
      'control_ad';
    const proposed: ComparisonEntry = {
      status: 'proposed',
      comparison_id: null,
      arms:
        creative_recommendations.length > 0
          ? [`${leadAd} current opening`, `${leadAd} edited opening (${creative_recommendations[0].reference})`]
          : constraints.asksForPeerInspiration
            ? [`${leadAd} current client creative`, `${leadAd} with adapted single peer-inspired element`]
            : [`${leadAd} current control`, `${leadAd} isolated single-variable variant`],
      varied: [
        creative_recommendations.length > 0
          ? 'opening scene timing'
          : constraints.asksForPeerInspiration
            ? 'single peer-inspired messaging/visual element'
            : 'single isolated creative variable',
      ],
      held_fixed: ['eligible audience', 'placement', 'offer', 'CTA', 'dates', 'equal arm spend'],
      decision_rule: `Switch to the variant only if ${request.objective} improves on confirmed ${request.success_event} and ${request.secondary_metric} remains ${request.secondary_operator} ${request.secondary_limit_pct}% once both arms settle.`,
    };

    if (testFeasibility?.estimated_cost_usd != null) {
      proposed.estimated_cost_usd = testFeasibility.estimated_cost_usd;
      proposed.available_for_test_usd = unallocated_budget_usd;
      proposed.fits_budget = testFeasibility.fits_budget;
    }
    if (testFeasibility?.fits_deadline != null) {
      proposed.fits_deadline = testFeasibility.fits_deadline;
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

  if (constraints.referenceDeliveryId) {
    const refDel = filtered.deliveries.find((d) => d.delivery_id === constraints.referenceDeliveryId);
    if (refDel) {
      evidence_refs.push({
        source_id: refDel.delivery_id,
        detail: `Peer/reference extract for ${refDel.ad_id}: $${refDel.spend_usd} spend, ${refDel.impressions} impressions, ${refDel.clicks} clicks (non-comparable peer benchmark).`,
      });
    }
  }

  for (const ab of abSummaries) {
    evidence_refs.push({
      source_id: ab.comparison_id,
      detail: `Completed A/B test comparing ${ab.arms.map((a) => a.arm_id).join(' vs ')}${ab.is_confounded ? ' (multi-variable confounded)' : ''}.`,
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
      ? `Funded ${fundedSummary} based on confirmed ${request.as_of} evidence meeting ${request.secondary_metric} ${request.secondary_operator} ${request.secondary_limit_pct}%. Left $${unallocated_budget_usd} unallocated where remaining placements were capped, pending, ineligible, or violated guardrails; this plan would change once pending metrics settle or caps and guardrails shift.`
      : `Left full $${unallocated_budget_usd} budget unallocated because no eligible placement had confirmed outcomes meeting ${request.secondary_metric} ${request.secondary_operator} ${request.secondary_limit_pct}% by ${request.as_of}; this plan would change once pending cohorts settle within limits.`;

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
    testFeasibility,
    disappointingLaunchStatus,
  };
}
