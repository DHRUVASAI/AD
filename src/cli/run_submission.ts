import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { serializeOutputCsv } from '../lib/csv';
import {
  evaluateAgentPlan,
  generateEvaluationMarkdown,
  generateUsageReportMarkdown,
} from '../lib/evaluator';
import { AsyncMutex, runConcurrentBatch } from '../lib/orchestrator';
import type { AgentRunResult, CaseEvaluationVerdict } from '../lib/types';
import { GEMINI_MODEL, runCampaignAgent, runCampaignAgentBatch } from '../server/agent';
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

function resolveDefaultDataset(): string {
  if (process.env.DATASET_DIR) return path.resolve(process.env.DATASET_DIR);
  const direct = path.resolve(process.cwd(), 'dataset');
  if (fs.existsSync(path.join(direct, 'marketing_requests.csv'))) return direct;
  return path.resolve(process.cwd(), 'dataset_repo/dataset');
}

/**
 * Mutex-guarded RPM pacer that guarantees calls never exceed the Gemini API per-minute quota.
 */
class RpmPacer {
  private mutex = new AsyncMutex();
  private nextSlotMs = 0;
  private readonly minIntervalMs: number;

  constructor(rpm: number) {
    this.minIntervalMs = rpm > 0 ? Math.ceil(60_000 / rpm) : 0;
  }

  async waitForSlot(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    let waitMs = 0;
    await this.mutex.runExclusive(() => {
      const now = Date.now();
      if (now < this.nextSlotMs) {
        waitMs = this.nextSlotMs - now;
        this.nextSlotMs += this.minIntervalMs;
      } else {
        this.nextSlotMs = now + this.minIntervalMs;
      }
    });
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

async function main() {
  const split = parseArg('split', 'scored') === 'sample' ? 'sample' : 'scored';
  const mode = parseArg('mode', 'gemini_hybrid') === 'gemini_agent' ? 'gemini_agent' : 'gemini_hybrid';
  const concurrency = Math.max(1, Math.min(24, Number(parseArg('concurrency', '3')) || 3));
  const batchSize = Math.max(1, Math.min(15, Number(parseArg('batch-size', '10')) || 10));
  const rpm = Math.max(0, Number(parseArg('rpm', '13')) || 13);
  const limitArg = Number(parseArg('limit', '0'));
  const resume = parseArg('resume', 'true') !== 'false';
  const datasetDir = parseArg('dataset', resolveDefaultDataset());
  const rootDir = parseArg('out', process.cwd());
  const checkpointPath = path.resolve(process.cwd(), 'outputs', `checkpoint_${split}.jsonl`);

  const repo = new DatasetRepository(datasetDir);
  let requests = repo.getRequests(split);
  if (limitArg > 0) {
    requests = requests.slice(0, limitArg);
  }

  const completed = new Map<string, AgentRunResult>();
  if (!resume && fs.existsSync(checkpointPath)) {
    fs.unlinkSync(checkpointPath);
  }
  if (resume && fs.existsSync(checkpointPath)) {
    const lines = fs.readFileSync(checkpointPath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as AgentRunResult;
        if (parsed?.case_id && parsed?.output) {
          completed.set(parsed.case_id, parsed);
        }
      } catch {
        // Ignore partial line if prior run was abruptly killed
      }
    }
  }

  const pending = requests.filter((r) => !completed.has(r.case_id));
  console.log(
    `AdPulse Orchestrate CLI | split=${split} | model=${GEMINI_MODEL} | mode=${mode} | batchSize=${batchSize} | concurrency=${concurrency} | rpm=${rpm} | total=${requests.length} | resumed=${completed.size} | pending=${pending.length}`
  );

  fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
  const writeMutex = new AsyncMutex();
  const pacer = new RpmPacer(rpm);

  if (pending.length > 0) {
    // Chunk pending requests into batches (size=1 if gemini_agent full tool calling)
    const effectiveBatchSize = mode === 'gemini_agent' ? 1 : batchSize;
    const chunks: Array<{ chunkId: string; caseIds: string[] }> = [];
    for (let i = 0; i < pending.length; i += effectiveBatchSize) {
      const slice = pending.slice(i, i + effectiveBatchSize).map((r) => r.case_id);
      chunks.push({
        chunkId: `chunk_${String(Math.floor(i / effectiveBatchSize) + 1).padStart(3, '0')}`,
        caseIds: slice,
      });
    }

    const { state, errors } = await runConcurrentBatch({
      jobId: `cli_${Date.now().toString(36)}`,
      datasetSplit: split,
      mode,
      items: chunks,
      getKey: (c) => c.chunkId,
      concurrency,
      maxRetries: 6,
      baseDelayMs: 6000,
      worker: async (chunk) => {
        await pacer.waitForSlot();
        if (chunk.caseIds.length === 1) {
          return [await runCampaignAgent(repo, chunk.caseIds[0], mode)];
        }
        return runCampaignAgentBatch(repo, chunk.caseIds);
      },
      onResult: async (_chunkId, batchResults) => {
        await writeMutex.runExclusive(() => {
          const linesToAppend: string[] = [];
          for (const res of batchResults) {
            completed.set(res.case_id, res);
            linesToAppend.push(JSON.stringify(res));
          }
          fs.appendFileSync(checkpointPath, linesToAppend.join('\n') + '\n', 'utf8');
          console.log(
            `Progress: ${completed.size}/${requests.length} completed (+${batchResults.length} cases | ${batchResults.filter((r) => r.evaluation?.overall === 'PASS').length}/${batchResults.length} PASS)`
          );
        });
      },
    });

    console.log(
      `Batch pass finished in ${(state.elapsed_ms / 1000).toFixed(1)}s | failed_chunks=${errors.size} | retries=${state.retries} | peak_concurrency=${state.peak_concurrency}`
    );
    if (errors.size > 0) {
      for (const [k, msg] of errors.entries()) {
        console.error(`FAILED ${k}: ${msg.slice(0, 240)}`);
      }
    }
  }

  const ordered: AgentRunResult[] = requests
    .map((r): AgentRunResult | undefined => {
      const res = completed.get(r.case_id);
      if (!res) return undefined;
      const bundle = repo.getCaseEvidenceBundle(r.case_id);
      const freshEval = bundle ? evaluateAgentPlan(bundle, res.output) : res.evaluation;
      return freshEval ? { ...res, evaluation: freshEval } : { ...res };
    })
    .filter((r): r is AgentRunResult => r !== undefined);

  if (ordered.length !== requests.length) {
    console.error(
      `Incomplete run: ${ordered.length}/${requests.length} cases finished. Re-run with --resume=true to complete remaining cases.`
    );
    process.exit(1);
  }

  // Persist refreshed verdicts back to checkpoint so live web dashboard matches evaluation.md
  atomicWrite(
    checkpointPath,
    ordered.map((r) => JSON.stringify(r)).join('\n') + '\n'
  );

  const csv = serializeOutputCsv(ordered.map((r) => r.output));
  const verdicts = ordered
    .map((r) => r.evaluation)
    .filter((v): v is CaseEvaluationVerdict => Boolean(v));
  const evalMd = generateEvaluationMarkdown(
    verdicts,
    split === 'sample' ? 'Sample 37' : 'Scored 500 (Full Submission Run)'
  );
  const usageMd = generateUsageReportMarkdown(ordered.map((r) => r.usage));

  const csvPath = path.join(rootDir, 'output.csv');
  const evalPath = path.join(rootDir, 'evaluation', 'evaluation.md');
  const usagePath = path.join(rootDir, 'evaluation', 'usage_report.md');
  const tracesPath = path.join(rootDir, 'evaluation', 'traces', 'scored_traces.json');

  atomicWrite(csvPath, csv);
  atomicWrite(evalPath, evalMd);
  atomicWrite(usagePath, usageMd);
  atomicWrite(
    tracesPath,
    JSON.stringify(
      ordered.map((r) => ({
        case_id: r.case_id,
        mode: r.usage.mode,
        model: r.usage.model,
        usage: r.usage,
        evaluation: r.evaluation,
        traces: r.traces,
      })),
      null,
      2
    )
  );

  // Mirror into outputs/ for consistency
  atomicWrite(path.join(process.cwd(), 'outputs', 'output.csv'), csv);
  atomicWrite(path.join(process.cwd(), 'outputs', 'evaluation', 'evaluation.md'), evalMd);
  atomicWrite(path.join(process.cwd(), 'outputs', 'evaluation', 'usage_report.md'), usageMd);

  const passCount = verdicts.filter((v) => v.overall === 'PASS').length;
  const warnCount = verdicts.filter((v) => v.overall === 'WARN').length;
  const failCount = verdicts.filter((v) => v.overall === 'FAIL').length;
  const avgScore =
    verdicts.length > 0
      ? (verdicts.reduce((s, v) => s + v.overall_score, 0) / verdicts.length).toFixed(2)
      : '0';
  const totalTok = ordered.reduce((s, r) => s + r.usage.total_tokens, 0);
  const totalCost = ordered.reduce((s, r) => s + r.usage.estimated_cost_usd, 0);

  console.log(
    `COMPLETE: ${ordered.length}/${requests.length} rows written | Rubric PASS=${passCount} WARN=${warnCount} FAIL=${failCount} (avg ${avgScore}/100) | Total tokens=${totalTok.toLocaleString()} | Est. cost=$${totalCost.toFixed(4)}`
  );
  console.log(`Written:\n  - ${csvPath}\n  - ${evalPath}\n  - ${usagePath}\n  - ${tracesPath}`);
}

main().catch((err) => {
  console.error('CLI run failed:', err);
  process.exit(1);
});
