import test from 'node:test';
import assert from 'node:assert/strict';
import { OUTPUT_CSV_HEADERS, parseOutputCsv, serializeOutputCsv } from './csv';
import {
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
  assert.ok(brokenVerdict.decision.notes.some((n) => /Budget reconciliation mismatch/i.test(n)));
  assert.ok(brokenVerdict.decision.notes.some((n) => /Guardrail violation/i.test(n)));
});

test('markdown report generators emit valid evaluation.md and usage_report.md structures', () => {
  const repo = new DatasetRepository();
  const bundle = repo.getCaseEvidenceBundle('case_01')!;
  const verdict = evaluateAgentPlan(bundle, buildDeterministicPlan(bundle).plan);

  const evalMd = generateEvaluationMarkdown([verdict], 'Sample Test');
  assert.ok(evalMd.includes('| case_01 | **PASS** |'));

  const usage: TokenUsageRecord[] = [
    {
      case_id: 'case_01',
      model: 'gemini-4-hydrogen',
      provider: 'Google Gemini API',
      calls: 2,
      input_tokens: 1800,
      output_tokens: 450,
      total_tokens: 2250,
      estimated_cost_usd: 0.001125,
      latency_ms: 920,
      mode: 'gemini_agent',
      timestamp: new Date().toISOString(),
    },
  ];
  const usageMd = generateUsageReportMarkdown(usage);
  assert.ok(usageMd.includes('gemini-4-hydrogen'));
  assert.ok(usageMd.includes('2,250'));
});
