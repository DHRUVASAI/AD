import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDeterministicPlan,
  checkSecondaryLimit,
  evaluatePlacements,
  parseQuestionConstraints,
} from './optimizer';
import { DatasetRepository } from '../server/dataset';
import type { CaseEvidenceBundle } from './types';

function makeSyntheticBundle(overrides?: Partial<CaseEvidenceBundle>): CaseEvidenceBundle {
  return {
    request: {
      case_id: 'case_999',
      campaign_id: 'campaign_01',
      question: 'Allocate $150 across eligible markets keeping returns <= 8%.',
      as_of: '2026-06-05',
      decision_deadline: '2026-06-07',
      budget_usd: 150,
      objective: 'cost_per_outcome',
      success_event: 'fulfilled_order',
      outcome_value_usd: null,
      incentive_cost_usd: null,
      secondary_metric: 'return_rate',
      secondary_operator: '<=',
      secondary_limit_pct: 8,
      dataset_split: 'scored',
    },
    brief: null,
    scopes: [
      {
        scope_id: 'scope_a',
        case_id: 'case_999',
        country: 'US',
        region: 'Austin',
        audience: 'adults',
        platform: 'Facebook',
        channel: 'facebook_feed',
        device: 'mobile',
        os: 'iOS',
        language: 'en-US',
        age_band: '18+',
        eligible: 1,
        max_spend_usd: 100,
      },
      {
        scope_id: 'scope_b',
        case_id: 'case_999',
        country: 'US',
        region: 'Denver',
        audience: 'adults',
        platform: 'Facebook',
        channel: 'facebook_feed',
        device: 'mobile',
        os: 'iOS',
        language: 'en-US',
        age_band: '18+',
        eligible: 0,
        max_spend_usd: 100,
      },
    ],
    ads: [
      {
        ad_id: 'ad_1',
        campaign_id: 'campaign_01',
        ad_copy: 'Fast shipping',
        cta: 'Shop Now',
        media_path: '',
        ad_source: 'campaign',
        brand: 'TestBrand',
      },
      {
        ad_id: 'ad_2',
        campaign_id: 'campaign_01',
        ad_copy: 'Big discount',
        cta: 'Shop Now',
        media_path: '',
        ad_source: 'campaign',
        brand: 'TestBrand',
      },
    ],
    peer_ads: [],
    deliveries: [
      {
        delivery_id: 'del_1',
        scope_id: 'scope_a',
        delivery_date: '2026-06-01',
        impressions: 5000,
        clicks: 120,
        interactions: 150,
        video_starts: null,
        spend_usd: 80,
        ad_id: 'ad_1',
      },
      {
        delivery_id: 'del_2',
        scope_id: 'scope_a',
        delivery_date: '2026-06-01',
        impressions: 5000,
        clicks: 200,
        interactions: 220,
        video_starts: null,
        spend_usd: 80,
        ad_id: 'ad_2',
      },
      {
        delivery_id: 'del_3',
        scope_id: 'scope_b',
        delivery_date: '2026-06-01',
        impressions: 5000,
        clicks: 200,
        interactions: 220,
        video_starts: null,
        spend_usd: 50,
        ad_id: 'ad_1',
      },
    ],
    outcome_reports: [
      {
        report_id: 'out_1',
        delivery_id: 'del_1',
        event: 'fulfilled_order',
        stage: 'outcome',
        count: 10,
        reported_on: '2026-06-04',
        settles_on: null,
        measurement_definition: null,
      },
      {
        report_id: 'out_2',
        delivery_id: 'del_2',
        event: 'fulfilled_order',
        stage: 'outcome',
        count: 20,
        reported_on: '2026-06-04',
        settles_on: null,
        measurement_definition: null,
      },
      {
        report_id: 'out_3',
        delivery_id: 'del_3',
        event: 'fulfilled_order',
        stage: 'outcome',
        count: 25,
        reported_on: '2026-06-04',
        settles_on: null,
        measurement_definition: null,
      },
    ],
    secondary_reports: [
      {
        report_id: 'sec_1',
        delivery_id: 'del_1',
        metric: 'return_rate',
        numerator: 2,
        denominator: 25, // exactly 8.0% — inclusive boundary pass
        window_days: 7,
        reported_on: '2026-06-05',
        settles_on: null,
      },
      {
        report_id: 'sec_2',
        delivery_id: 'del_2',
        metric: 'return_rate',
        numerator: null, // pending at cutoff
        denominator: null,
        window_days: 7,
        reported_on: '2026-06-05',
        settles_on: '2026-06-06',
      },
      {
        report_id: 'sec_2_future',
        delivery_id: 'del_2',
        metric: 'return_rate',
        numerator: 1,
        denominator: 25, // settles AFTER as_of — MUST be ignored
        window_days: 7,
        reported_on: '2026-06-06',
        settles_on: null,
      },
      {
        report_id: 'sec_3',
        delivery_id: 'del_3',
        metric: 'return_rate',
        numerator: 1,
        denominator: 25,
        window_days: 7,
        reported_on: '2026-06-04',
        settles_on: null,
      },
    ],
    ad_limits: [],
    ab_tests: [],
    video_segments: [],
    ...overrides,
  };
}

test('checkSecondaryLimit enforces inclusive boundaries for <= and >= operators', () => {
  assert.equal(checkSecondaryLimit(8.0, '<=', 8.0), true);
  assert.equal(checkSecondaryLimit(8.01, '<=', 8.0), false);
  assert.equal(checkSecondaryLimit(92.0, '>=', 92.0), true);
  assert.equal(checkSecondaryLimit(91.99, '>=', 92.0), false);
  assert.equal(checkSecondaryLimit(null, '<=', 8.0), null);
});

test('optimizer respects as_of cutoff, pending secondary guardrails, and ineligible scopes', () => {
  const bundle = makeSyntheticBundle();
  const { plan, placements } = buildDeterministicPlan(bundle);

  // ad_2 in scope_a must remain pending because sec_2_future is after as_of
  const ad2 = placements.find((p) => p.ad_id === 'ad_2' && p.scope_id === 'scope_a');
  assert.equal(ad2?.secondary_status, 'pending');
  assert.equal(ad2?.secondary_meets_limit, null);
  assert.equal(ad2?.fundable, false);

  // scope_b is ineligible even though it has cheapest CPO
  const scopeB = placements.find((p) => p.scope_id === 'scope_b');
  assert.equal(scopeB?.fundable, false);

  // Only ad_1 in scope_a is fundable, capped at scope_a max_spend_usd = 100
  assert.deepEqual(plan.allocations, [
    { ad_variant_id: 'ad_1', scope: { scope_id: 'scope_a' }, allocation_usd: 100 },
  ]);
  assert.equal(plan.unallocated_budget_usd, 50);
});

test('optimizer respects ad_limits $0 cap and net_value positive profitability filter', () => {
  const bundle = makeSyntheticBundle({
    request: {
      ...makeSyntheticBundle().request,
      objective: 'net_value',
      outcome_value_usd: 15,
      incentive_cost_usd: 5, // net $10/outcome -> 10 outcomes * 10 - 80 spend = +$20 net value
    },
    ad_limits: [
      {
        limit_id: 'lim_01',
        scope_id: 'scope_a',
        ad_id: 'ad_1',
        max_spend_usd: 45,
        remaining_capacity: null,
        effective_on: '2026-06-05',
        reported_on: '2026-06-05',
        reason: 'Operations cap at $45',
      },
    ],
  });

  const { plan } = buildDeterministicPlan(bundle);
  assert.equal(plan.allocations.length, 1);
  assert.equal(plan.allocations[0].allocation_usd, 45);
  assert.equal(plan.unallocated_budget_usd, 105);

  // If net value is negative (outcome_value_usd = 5 => 10 * 5 - 80 = -30), refuse to fund
  const negativeNet = makeSyntheticBundle({
    request: {
      ...makeSyntheticBundle().request,
      objective: 'net_value',
      outcome_value_usd: 5,
      incentive_cost_usd: 0,
    },
  });
  const negPlan = buildDeterministicPlan(negativeNet).plan;
  assert.equal(negPlan.allocations.length, 0);
  assert.equal(negPlan.unallocated_budget_usd, 150);
});

test('parseQuestionConstraints extracts single block, min outcomes, per-ad contribution, and test costs', () => {
  const req = makeSyntheticBundle().request;
  req.question =
    'We can run one more $125 block. Require at least 9 confirmed outcomes. Signed terms: $22 per qualifying unit for ad_09 and $25 for ad_11. Follow-up test costs $35 per arm plus a $20 edit fee.';
  const c = parseQuestionConstraints(req);
  assert.equal(c.singleBlockUsd, 125);
  assert.equal(c.minConfirmedOutcomes, 9);
  assert.equal(c.perAdContributionUsd['ad_09'], 22);
  assert.equal(c.perAdContributionUsd['ad_11'], 25);
  assert.equal(c.testArmCostUsd, 35);
  assert.equal(c.testFixedFeeUsd, 20);
});

test('optimizer achieves 37/37 exact allocation match against official sample_output.csv', () => {
  const repo = new DatasetRepository();
  const samples = repo.getRequests('sample');
  assert.equal(samples.length, 37);

  for (const s of samples) {
    const bundle = repo.getCaseEvidenceBundle(s.case_id);
    assert.ok(bundle, `Missing bundle for ${s.case_id}`);
    const { plan } = buildDeterministicPlan(bundle);
    const gt = bundle.sample_ground_truth;
    assert.ok(gt, `Missing sample ground truth for ${s.case_id}`);

    const predKeyMap = new Map(
      plan.allocations.map((a) => [`${a.scope.scope_id}::${a.ad_variant_id}`, a.allocation_usd])
    );
    const gtKeyMap = new Map(
      gt.allocations.map((a) => [`${a.scope.scope_id}::${a.ad_variant_id}`, a.allocation_usd])
    );

    assert.equal(
      predKeyMap.size,
      gtKeyMap.size,
      `${s.case_id}: allocation count mismatch pred=${JSON.stringify(plan.allocations)} gt=${JSON.stringify(gt.allocations)}`
    );
    for (const [k, v] of gtKeyMap.entries()) {
      assert.ok(
        Math.abs((predKeyMap.get(k) ?? -1) - v) <= 0.5,
        `${s.case_id}: mismatch on ${k} pred=${predKeyMap.get(k)} gt=${v}`
      );
    }
    assert.ok(
      Math.abs(plan.unallocated_budget_usd - gt.unallocated_budget_usd) <= 0.5,
      `${s.case_id}: unallocated mismatch pred=${plan.unallocated_budget_usd} gt=${gt.unallocated_budget_usd}`
    );
  }

  // Also ensure evaluatePlacements runs cleanly on case_01
  const b1 = repo.getCaseEvidenceBundle('case_01')!;
  const ev1 = evaluatePlacements(b1);
  assert.ok(ev1.placements.length >= 2);
});
