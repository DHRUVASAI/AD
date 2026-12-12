import test from 'node:test';
import assert from 'node:assert/strict';
import { OUTPUT_CSV_HEADERS, parseOutputCsv, serializeOutputCsv } from './csv';
import {
  detectRationaleLeakage,
  evaluateAgentPlan,
  generateEvaluationMarkdown,
  generateUsageReportMarkdown,
} from './evaluator';
import { buildDeterministicPlan } from './optimizer';
import { DatasetRepository } from '../server/dataset';
import type { OutputRow, TokenUsageRecord } from './types';

test('CSV serializer and parser round-trip with exact output.csv contract headers and compact JSON', () => {
  const rows: OutputRow[] = [
    {
      case_id: 'case_01',
      allocations: [{ ad_variant_id: 'ad_12', scope: { scope_id: 'scope_110' }, allocation_usd: 55 }],
      unallocated_budget_usd: 15,
      decision_metrics: [
        {
          ad_variant_id: 'ad_12',
          scope: { scope_id: 'scope_110' },
          primary: { name: 'cost_per_outcome', value: 9, unit: 'USD', status: 'confirmed' },
          secondary: {
            name: 'seven_day_uninstall_rate',
            value: 4,
            unit: 'percent',
            status: 'confirmed',
            operator: '<=',
            limit: 10,
            meets_limit: true,
          },
        },
      ],
      creative_recommendations: [],
      comparisons: [],
      evidence_refs: [{ source_id: 'secondary-report_02', detail: '1 uninstall across 25 installs.' }],
      rationale: 'Funded Boston "text" variant, holding $15 unallocated.',
    },
  ];

  const csv = serializeOutputCsv(rows);
  assert.ok(!csv.includes('\r'), 'CSV must use LF line endings');
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], OUTPUT_CSV_HEADERS.join(','));

  const parsed = parseOutputCsv(csv);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].case_id, 'case_01');
  assert.equal(parsed[0].unallocated_budget_usd, 15);
  assert.equal(parsed[0].allocations[0].allocation_usd, 55);
  assert.equal(parsed[0].rationale, 'Funded Boston "text" variant, holding $15 unallocated.');
});

test('evaluator detects guardrail breaches and budget reconciliation errors', () => {
  const repo = new DatasetRepository();
  const bundle = repo.getCaseEvidenceBundle('case_01')!;
  const { plan } = buildDeterministicPlan(bundle);

  // Baseline plan must PASS cleanly
  const cleanVerdict = evaluateAgentPlan(bundle, plan);
  assert.equal(cleanVerdict.overall, 'PASS');
  assert.equal(cleanVerdict.sample_match?.allocations_exact_match, true);

  // Mutate plan to fund ad_13 in Boston (scope_110) which violates <= 10% uninstall rate AND breaks budget reconciliation
  const brokenPlan: OutputRow = {
    ...plan,
    allocations: [
      { ad_variant_id: 'ad_13', scope: { scope_id: 'scope_110' }, allocation_usd: 150 },
    ],
    unallocated_budget_usd: 100, // 150 + 100 = 250 != 180
  };
  const brokenVerdict = evaluateAgentPlan(bundle, brokenPlan);
  assert.equal(brokenVerdict.decision.passed, false);
  assert.equal(brokenVerdict.overall, 'FAIL');
  assert.ok(brokenVerdict.decision.notes.some((n) => /Budget reconciliation mismatch/i.test(n)));
  assert.ok(brokenVerdict.decision.notes.some((n) => /Guardrail violation/i.test(n)));
});

test('detectRationaleLeakage and stricter evaluator flag self-talk and internal solver references', () => {
  const leaked =
    "We allocated $125 to ad_09 because it yields $22 vs $25? Wait, let's verify contributions: looking at the verified optimal allocation provided in the evidence, ad_09 is funded.";
  const findings = detectRationaleLeakage(leaked);
  assert.ok(findings.length >= 3, `Expected >= 3 leakage findings, got ${findings.length}`);

  const clean =
    'Allocated $125 to ad_09 in Twin Cities because its 280 confirmed units at $22/unit deliver $4,819.36 net value (3.61% late gift fulfillment <= 6% limit), beating ad_11 ($4,259.36). Reallocating would require a higher conversion rate on ad_11 or a late-fulfillment breach above 6%.';
  assert.equal(detectRationaleLeakage(clean).length, 0);

  const repo = new DatasetRepository();
  const bundle = repo.getCaseEvidenceBundle('case_36')!;
  const { plan } = buildDeterministicPlan(bundle);
  const leakedVerdict = evaluateAgentPlan(bundle, { ...plan, rationale: leaked });
  assert.notEqual(leakedVerdict.overall, 'PASS', 'Leaked rationale must never PASS');
  assert.ok(leakedVerdict.reasoning.notes.some((n) => /Rationale leakage/i.test(n)));
});

test('optimizer & evaluator enforce indivisible blocks, signed ad_limit contributions, and settled-zero vs pending rules', () => {
  const repo = new DatasetRepository();

  // case_54: indivisible single-block booking (ad_41=$150 wins with 11 projected outcomes vs ad_42=$71 with 7; no partial split)
  const b54 = repo.getCaseEvidenceBundle('case_54')!;
  const det54 = buildDeterministicPlan(b54);
  assert.equal(det54.plan.allocations.length, 1);
  assert.equal(det54.plan.allocations[0].ad_variant_id, 'ad_41');
  assert.equal(det54.plan.allocations[0].allocation_usd, 150);
  assert.equal(det54.plan.unallocated_budget_usd, 10);

  // Splitting case_54 across two blocks must be flagged as FAIL by the evaluator
  const split54 = evaluateAgentPlan(b54, {
    ...det54.plan,
    allocations: [
      { ad_variant_id: 'ad_42', scope: { scope_id: 'scope_336' }, allocation_usd: 71 },
      { ad_variant_id: 'ad_41', scope: { scope_id: 'scope_336' }, allocation_usd: 89 },
    ],
    unallocated_budget_usd: 0,
  });
  assert.equal(split54.overall, 'FAIL');
  assert.ok(split54.decision.notes.some((n) => /Indivisible single-block/i.test(n)));

  // case_59: signed contribution embedded in ad_limits.reason ($9.20 vs $6.30) -> ad_101 wins at $135
  const b59 = repo.getCaseEvidenceBundle('case_59')!;
  const det59 = buildDeterministicPlan(b59);
  assert.equal(det59.plan.allocations.length, 1);
  assert.equal(det59.plan.allocations[0].ad_variant_id, 'ad_101');
  assert.equal(det59.plan.allocations[0].allocation_usd, 135);

  // case_55 (settled zero) requires proposed test; case_83 (pending) forbids premature revision test
  const b55 = repo.getCaseEvidenceBundle('case_55')!;
  const det55 = buildDeterministicPlan(b55);
  assert.equal(det55.disappointingLaunchStatus, 'settled_zero');
  assert.ok(det55.plan.comparisons.some((c) => c.status === 'proposed'));

  const b83 = repo.getCaseEvidenceBundle('case_83')!;
  const det83 = buildDeterministicPlan(b83);
  assert.equal(det83.disappointingLaunchStatus, 'pending');
  assert.equal(det83.plan.comparisons.some((c) => c.status === 'proposed'), false);

  const premature83 = evaluateAgentPlan(b83, {
    ...det83.plan,
    comparisons: [
      {
        status: 'proposed',
        comparison_id: null,
        arms: ['a', 'b'],
        varied: ['copy'],
        held_fixed: ['audience'],
      },
    ],
  });
  assert.ok(premature83.reasoning.notes.some((n) => /Prematurely proposed/i.test(n)));
});

test('markdown report generators emit valid evaluation.md and usage_report.md structures', () => {
  const repo = new DatasetRepository();
  const bundle = repo.getCaseEvidenceBundle('case_01')!;
  const verdict = evaluateAgentPlan(bundle, buildDeterministicPlan(bundle).plan);

  const evalMd = generateEvaluationMarkdown([verdict], 'Sample Test');
  assert.ok(evalMd.includes('## Rubric Diagnostic Checks'));
  assert.ok(evalMd.includes('| case_01 | **PASS** |'));

  const usage: TokenUsageRecord[] = [
    {
      case_id: 'case_01',
      model: 'gemini-3.5-flash-lite',
      provider: 'Google Gemini API',
      calls: 2,
      input_tokens: 1800,
      output_tokens: 450,
      total_tokens: 2250,
      estimated_cost_usd: 0.00036,
      latency_ms: 920,
      mode: 'gemini_agent',
      timestamp: new Date().toISOString(),
    },
  ];
  const usageMd = generateUsageReportMarkdown(usage);
  assert.ok(usageMd.includes('gemini-3.5-flash-lite'));
  assert.ok(usageMd.includes('2,250'));
});
