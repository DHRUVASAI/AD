import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { serializeOutputCsv } from '../lib/csv';
import { generateEvaluationMarkdown, generateUsageReportMarkdown } from '../lib/evaluator';
import { AsyncMutex, runConcurrentBatch } from '../lib/orchestrator';
import type { AgentRunResult, CaseEvaluationVerdict } from '../lib/types';
import { runCampaignAgent } from '../server/agent';
import { DatasetRepository } from '../server/dataset';

function parseArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const match = process.argv.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : fallback;
}

function atomicWrite(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

async function main() {
  const split = parseArg('split', 'scored') === 'sample' ? 'sample' : 'scored';
  const mode = parseArg('mode', 'gemini_hybrid') === 'gemini_agent' ? 'gemini_agent' : 'gemini_hybrid';
  const concurrency = Math.max(1, Math.min(12, Number(parseArg('concurrency', '6')) || 6));
  const limitArg = Number(parseArg('limit', '0'));
  const datasetDir = parseArg('dataset', path.resolve(process.cwd(), 'dataset_repo/dataset'));
  const outDir = parseArg('out', path.resolve(process.cwd(), 'outputs'));

  const repo = new DatasetRepository(datasetDir);
  let requests = repo.getRequests(split);
  if (limitArg > 0) {
    requests = requests.slice(0, limitArg);
  }

  console.log(
    `Starting AdPulse Orchestrate CLI | split=${split} | cases=${requests.length} | mode=${mode} | concurrency=${concurrency}`
  );

  const writeMutex = new AsyncMutex();
  const completed = new Map<string, AgentRunResult>();

  const { state, errors } = await runConcurrentBatch({
    jobId: `cli_${Date.now().toString(36)}`,
    datasetSplit: split,
    mode,
    items: requests,
    getKey: (r) => r.case_id,
    concurrency,
    maxRetries: 3,
    baseDelayMs: 600,
    worker: async (r) => runCampaignAgent(repo, r.case_id, mode),
    onResult: async (caseId, result) => {
      await writeMutex.runExclusive(() => {
        completed.set(caseId, result);
        if (completed.size % 10 === 0 || completed.size === requests.length) {
          console.log(
            `Progress: ${completed.size}/${requests.length} completed (${result.evaluation?.overall ?? 'N/A'})`
          );
        }
      });
    },
  });

  const ordered = requests
    .map((r) => completed.get(r.case_id))
    .filter((r): r is AgentRunResult => Boolean(r));

  const csv = serializeOutputCsv(ordered.map((r) => r.output));
  const verdicts = ordered
    .map((r) => r.evaluation)
    .filter((v): v is CaseEvaluationVerdict => Boolean(v));
  const evalMd = generateEvaluationMarkdown(verdicts, split === 'sample' ? 'Sample 37' : 'Scored 500');
  const usageMd = generateUsageReportMarkdown(ordered.map((r) => r.usage));

  atomicWrite(path.join(outDir, 'output.csv'), csv);
  atomicWrite(path.join(outDir, 'evaluation', 'evaluation.md'), evalMd);
  atomicWrite(path.join(outDir, 'evaluation', 'usage_report.md'), usageMd);
  atomicWrite(
    path.join(outDir, 'traces', `traces_${split}.json`),
    JSON.stringify(
      ordered.map((r) => ({ case_id: r.case_id, traces: r.traces, usage: r.usage })),
      null,
      2
    )
  );

  console.log(
    `Finished in ${(state.elapsed_ms / 1000).toFixed(1)}s | completed=${ordered.length} | failed=${errors.size} | retries=${state.retries} | peak_concurrency=${state.peak_concurrency}`
  );
  console.log(`Artifacts written to ${outDir}/output.csv, ${outDir}/evaluation/evaluation.md, ${outDir}/evaluation/usage_report.md`);
}

main().catch((err) => {
  console.error('CLI run failed:', err);
  process.exit(1);
});
