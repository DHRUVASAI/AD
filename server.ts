import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { serializeOutputCsv } from './src/lib/csv';
import {
  evaluateAgentPlan,
  generateEvaluationMarkdown,
  generateUsageReportMarkdown,
} from './src/lib/evaluator';
import { buildDeterministicPlan } from './src/lib/optimizer';
import { AsyncMutex, PerKeyLock, runConcurrentBatch } from './src/lib/orchestrator';
import type { AgentRunResult, BatchJobState, CaseEvaluationVerdict } from './src/lib/types';
import { runCampaignAgent } from './src/server/agent';
import { DatasetRepository } from './src/server/dataset';

const PORT = 3000;
const OUTPUTS_DIR = path.resolve(process.cwd(), 'outputs');
const EVAL_DIR = path.join(OUTPUTS_DIR, 'evaluation');

fs.mkdirSync(EVAL_DIR, { recursive: true });

function atomicWriteFile(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const repo = new DatasetRepository();

  // Precompute read-only Sample 37 deterministic solver benchmark once at startup (< 150ms)
  const cachedSampleBenchmarkVerdicts: CaseEvaluationVerdict[] = repo
    .getRequests('sample')
    .map((sr) => {
      const bundle = repo.getCaseEvidenceBundle(sr.case_id)!;
      const det = buildDeterministicPlan(bundle);
      return evaluateAgentPlan(bundle, det.plan);
    });

  // Race-condition-protected shared execution ledger
  const storeMutex = new AsyncMutex();
  const singleRunLock = new PerKeyLock();
  const resultsByCaseId = new Map<string, AgentRunResult>();

  // Hydrate previously executed Gemini batch results if checkpoint exists
  const checkpointFile = path.join(OUTPUTS_DIR, 'checkpoint_scored.jsonl');
  if (fs.existsSync(checkpointFile)) {
    for (const line of fs.readFileSync(checkpointFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as AgentRunResult;
        if (rec?.case_id && rec?.output) resultsByCaseId.set(rec.case_id, rec);
      } catch {
        // Ignore partial line
      }
    }
  }
  let activeAbortController: AbortController | null = null;
  let currentBatchState: BatchJobState = {
    job_id: 'idle',
    status: 'idle',
    dataset_split: 'sample',
    mode: 'gemini_hybrid',
    concurrency: 4,
    total_cases: 0,
    completed_cases: 0,
    failed_cases: 0,
    active_workers: 0,
    peak_concurrency: 0,
    lock_acquisitions: 0,
    retries: 0,
    dedup_skips: 0,
    started_at: null,
    finished_at: null,
    elapsed_ms: 0,
    active_case_ids: [],
    recent_logs: [],
  };

  // SSE clients subscribed to live orchestrator progress
  const sseClients = new Set<Response>();
  const broadcastBatchState = (state: BatchJobState) => {
    currentBatchState = state;
    const payload = `data: ${JSON.stringify(state)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  // Persist output.csv, evaluation.md, usage_report.md atomically under mutex
  const persistOutputsLocked = (split: 'sample' | 'scored') => {
    const requests = repo.getRequests(split);
    const orderedResults = requests
      .map((r) => resultsByCaseId.get(r.case_id))
      .filter((r): r is AgentRunResult => Boolean(r));

    if (orderedResults.length === 0) return;

    const csv = serializeOutputCsv(orderedResults.map((r) => r.output));
    const verdicts = orderedResults
      .map((r) => r.evaluation)
      .filter((v): v is CaseEvaluationVerdict => Boolean(v));
    const evalMd = generateEvaluationMarkdown(verdicts, split === 'sample' ? 'Sample 37' : 'Scored 500');
    const usageMd = generateUsageReportMarkdown(orderedResults.map((r) => r.usage));

    atomicWriteFile(path.join(OUTPUTS_DIR, 'output.csv'), csv);
    atomicWriteFile(path.join(EVAL_DIR, 'evaluation.md'), evalMd);
    atomicWriteFile(path.join(EVAL_DIR, 'usage_report.md'), usageMd);
  };

  // --- API ROUTES ---

  app.get('/api/summary', (_req: Request, res: Response) => {
    const stats = repo.getSummaryStats();
    const completed = [...resultsByCaseId.values()];
    const passCount = completed.filter((r) => r.evaluation?.overall === 'PASS').length;
    const sampleCompleted = completed.filter((r) => r.evaluation?.sample_match?.has_ground_truth);
    const sampleExact = sampleCompleted.filter(
      (r) => r.evaluation?.sample_match?.allocations_exact_match
    ).length;
    const totalTokens = completed.reduce((s, r) => s + r.usage.total_tokens, 0);
    const totalCostUsd = completed.reduce((s, r) => s + r.usage.estimated_cost_usd, 0);

    res.json({
      ...stats,
      executed_count: completed.length,
      evaluated_pass_count: passCount,
      sample_evaluated_count: sampleCompleted.length,
      sample_exact_match_count: sampleExact,
      total_tokens: totalTokens,
      total_cost_usd: totalCostUsd,
      gemini_configured: Boolean(
        process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
      ),
      batch_state: currentBatchState,
    });
  });

  app.get('/api/campaigns', (_req: Request, res: Response) => {
    res.json({ campaigns: repo.getCampaigns() });
  });

  app.get('/api/cases', (req: Request, res: Response) => {
    const splitParam = req.query.split as string | undefined;
    const split = splitParam === 'sample' || splitParam === 'scored' ? splitParam : undefined;
    const campaignId = typeof req.query.campaign_id === 'string' ? req.query.campaign_id : undefined;
    const objective = typeof req.query.objective === 'string' ? req.query.objective : undefined;
    const search = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

    let list = repo.getRequests(split);
    if (campaignId && campaignId !== 'all') {
      list = list.filter((r) => r.campaign_id === campaignId);
    }
    if (objective && objective !== 'all') {
      list = list.filter((r) => r.objective === objective);
    }
    if (search) {
      list = list.filter(
        (r) =>
          r.case_id.toLowerCase().includes(search) ||
          r.campaign_id.toLowerCase().includes(search) ||
          r.question.toLowerCase().includes(search) ||
          r.success_event.toLowerCase().includes(search)
      );
    }

    const enriched = list.map((r) => {
      const run = resultsByCaseId.get(r.case_id);
      const brief = repo.getCampaignBrief(r.campaign_id);
      return {
        ...r,
        brand: brief?.brand ?? r.campaign_id,
        has_result: Boolean(run),
        verdict: run?.evaluation?.overall ?? null,
        verdict_score: run?.evaluation?.overall_score ?? null,
        sample_exact_match: run?.evaluation?.sample_match?.allocations_exact_match ?? null,
        allocated_usd: run
          ? run.output.allocations.reduce((s, a) => s + a.allocation_usd, 0)
          : null,
      };
    });

    res.json({ total: enriched.length, cases: enriched });
  });

  app.get('/api/cases/:caseId', (req: Request, res: Response) => {
    const caseId = String(req.params.caseId || '');
    if (!/^case_\d+$/.test(caseId)) {
      res.status(400).json({ error: 'Invalid case_id format.' });
      return;
    }
    const bundle = repo.getCaseEvidenceBundle(caseId);
    if (!bundle) {
      res.status(404).json({ error: `Case ${caseId} not found.` });
      return;
    }

    const deterministic = buildDeterministicPlan(bundle);
    const deterministicEval = evaluateAgentPlan(bundle, deterministic.plan);
    const agentRun = resultsByCaseId.get(caseId) ?? null;

    res.json({
      bundle,
      deterministic_reference: {
        plan: deterministic.plan,
        placements: deterministic.placements,
        ab_summaries: deterministic.abSummaries,
        video_insights: deterministic.videoInsights,
        evaluation: deterministicEval,
      },
      agent_run: agentRun,
    });
  });

  // Safe static media proxy confined to dataset_repo/dataset/media/
  app.get('/api/media/*', (req: Request, res: Response) => {
    const rel = String(req.params[0] || '');
    const resolved = repo.resolveMediaFile(rel);
    if (!resolved) {
      res.status(404).json({ error: 'Media asset not found.' });
      return;
    }
    res.sendFile(resolved);
  });

  // Run single case with Gemini multimodal + tool-calling agent
  app.post('/api/run/single', async (req: Request, res: Response) => {
    const caseId = typeof req.body?.case_id === 'string' ? req.body.case_id : '';
    const mode =
      req.body?.mode === 'gemini_agent' || req.body?.mode === 'gemini_hybrid'
        ? req.body.mode
        : 'gemini_agent';

    if (!/^case_\d+$/.test(caseId)) {
      res.status(400).json({ error: 'Invalid case_id format.' });
      return;
    }
    const requestRow = repo.getRequest(caseId);
    if (!requestRow) {
      res.status(404).json({ error: `Case ${caseId} not found.` });
      return;
    }

    try {
      const runResult = await singleRunLock.runForKey(caseId, async () => {
        const result = await runCampaignAgent(repo, caseId, mode);
        await storeMutex.runExclusive(() => {
          resultsByCaseId.set(caseId, result);
          persistOutputsLocked(requestRow.dataset_split);
        });
        return result;
      });
      res.json({ result: runResult });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(502).json({ error: msg });
    }
  });

  // Launch concurrent batch orchestration job
  app.post('/api/run/batch', (req: Request, res: Response) => {
    if (currentBatchState.status === 'running') {
      res.status(409).json({ error: 'A batch orchestration job is already running.' });
      return;
    }

    const split: 'sample' | 'scored' = req.body?.dataset_split === 'scored' ? 'scored' : 'sample';
    const mode: 'gemini_agent' | 'gemini_hybrid' =
      req.body?.mode === 'gemini_agent' ? 'gemini_agent' : 'gemini_hybrid';
    const concurrency = Math.max(1, Math.min(12, Number(req.body?.concurrency) || 4));
    const limit = Math.max(1, Math.min(500, Number(req.body?.limit) || (split === 'sample' ? 37 : 25)));
    const skipCompleted = Boolean(req.body?.skip_completed);

    let items = repo.getRequests(split);
    if (skipCompleted) {
      items = items.filter((r) => !resultsByCaseId.has(r.case_id));
    }
    items = items.slice(0, limit);

    if (items.length === 0) {
      res.status(400).json({ error: 'No pending cases match the selected batch criteria.' });
      return;
    }

    const jobId = `job_${Date.now().toString(36)}`;
    activeAbortController = new AbortController();

    res.status(202).json({
      job_id: jobId,
      total_cases: items.length,
      concurrency,
      dataset_split: split,
      mode,
    });

    // Run asynchronously with bounded concurrency + mutex + per-key locking
    void runConcurrentBatch({
      jobId,
      datasetSplit: split,
      mode,
      items,
      getKey: (item) => item.case_id,
      concurrency,
      maxRetries: 2,
      baseDelayMs: 500,
      signal: activeAbortController.signal,
      worker: async (item) => runCampaignAgent(repo, item.case_id, mode),
      onResult: async (caseId, result) => {
        await storeMutex.runExclusive(() => {
          resultsByCaseId.set(caseId, result);
        });
      },
      onStateChange: (state) => {
        broadcastBatchState(state);
      },
    })
      .then(async () => {
        await storeMutex.runExclusive(() => {
          persistOutputsLocked(split);
        });
      })
      .finally(() => {
        activeAbortController = null;
      });
  });

  app.post('/api/run/cancel', (_req: Request, res: Response) => {
    if (activeAbortController) {
      activeAbortController.abort();
      res.json({ cancelled: true });
      return;
    }
    res.json({ cancelled: false });
  });

  app.get('/api/run/status', (_req: Request, res: Response) => {
    res.json({ state: currentBatchState });
  });

  // SSE stream for real-time batch orchestrator telemetry
  app.get('/api/run/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify(currentBatchState)}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  // Whole-agent evaluator endpoint (evaluates all executed Gemini results + deterministic benchmark across Sample 37)
  app.get('/api/evaluate', (req: Request, res: Response) => {
    const splitParam = req.query.split as string | undefined;
    const split: 'sample' | 'scored' | 'all' =
      splitParam === 'sample' || splitParam === 'scored' ? splitParam : 'all';

    const executed = [...resultsByCaseId.values()].filter((r) => {
      if (split === 'all') return true;
      const reqRow = repo.getRequest(r.case_id);
      return reqRow?.dataset_split === split;
    });

    // Use cached Sample 37 deterministic baseline merged with any newly executed Gemini runs
    const sampleBenchmarkVerdicts: CaseEvaluationVerdict[] = cachedSampleBenchmarkVerdicts.map(
      (base) => resultsByCaseId.get(base.case_id)?.evaluation ?? base
    );

    const executedVerdicts = executed
      .map((r) => r.evaluation)
      .filter((v): v is CaseEvaluationVerdict => Boolean(v));
    const activeVerdicts = executedVerdicts.length > 0 ? executedVerdicts : sampleBenchmarkVerdicts;
    const usageRecords = executed.map((r) => r.usage);

    const exactMatches = activeVerdicts.filter((v) => v.sample_match?.allocations_exact_match).length;
    const withGroundTruth = activeVerdicts.filter((v) => v.sample_match?.has_ground_truth).length;

    res.json({
      mode: executedVerdicts.length > 0 ? 'agent_executed' : 'sample_solver_benchmark',
      executed_count: executed.length,
      summary: {
        total: activeVerdicts.length,
        pass: activeVerdicts.filter((v) => v.overall === 'PASS').length,
        warn: activeVerdicts.filter((v) => v.overall === 'WARN').length,
        fail: activeVerdicts.filter((v) => v.overall === 'FAIL').length,
        avg_score:
          activeVerdicts.length > 0
            ? Math.round(
                activeVerdicts.reduce((s, v) => s + v.overall_score, 0) / activeVerdicts.length
              )
            : 0,
        sample_ground_truth_total: withGroundTruth,
        sample_exact_matches: exactMatches,
      },
      verdicts: activeVerdicts,
      usage: usageRecords,
      evaluation_markdown: generateEvaluationMarkdown(
        activeVerdicts,
        executedVerdicts.length > 0 ? 'Executed Agent Run' : 'Sample 37 Solver Baseline'
      ),
      usage_markdown: generateUsageReportMarkdown(usageRecords),
    });
  });

  // Deliverable export routes (output.csv, evaluation.md, usage_report.md)
  app.get('/api/export/output.csv', (req: Request, res: Response) => {
    const split: 'sample' | 'scored' = req.query.split === 'sample' ? 'sample' : 'scored';
    const requests = repo.getRequests(split);
    const rows = requests
      .map((r) => resultsByCaseId.get(r.case_id)?.output)
      .filter((o): o is NonNullable<typeof o> => Boolean(o));

    if (rows.length === 0) {
      res.status(404).json({
        error: `No executed agent runs for ${split} split yet. Run a single case or batch job first to export output.csv.`,
      });
      return;
    }

    const csv = serializeOutputCsv(rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="output_${split}.csv"`);
    res.send(csv);
  });

  app.get('/api/export/evaluation.md', (_req: Request, res: Response) => {
    const executed = [...resultsByCaseId.values()];
    const verdicts =
      executed.length > 0
        ? executed
            .map((r) => r.evaluation)
            .filter((v): v is CaseEvaluationVerdict => Boolean(v))
        : cachedSampleBenchmarkVerdicts;

    const md = generateEvaluationMarkdown(
      verdicts,
      executed.length > 0 ? 'Executed Agent Run' : 'Sample 37 Solver Baseline'
    );
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="evaluation.md"');
    res.send(md);
  });

  app.get('/api/export/usage_report.md', (_req: Request, res: Response) => {
    const usageRecords = [...resultsByCaseId.values()].map((r) => r.usage);
    const md = generateUsageReportMarkdown(usageRecords);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="usage_report.md"');
    res.send(md);
  });

  // --- FRONTEND SERVING ---
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AdPulse Orchestrate server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
