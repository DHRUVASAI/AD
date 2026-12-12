# AdPulse Orchestrate — Campaign Budget Agent & Evaluation Suite

A full-stack multimodal AI campaign budget orchestrator, race-condition-free concurrent execution engine, and whole-agent evaluator built for the **HackerRank Orchestrate – December 2026 ("Are the Campaigns Working?")** challenge.

## Architecture Overview

1. **SQLite & Media Repository (`src/server/dataset.ts`)**
   - Reads all 8 official read-only SQLite databases (`ads.sqlite`, `case_scopes.sqlite`, `delivery_report.sqlite`, `outcome_reports.sqlite`, `secondary_reports.sqlite`, `ad_limits.sqlite`, `ab_tests.sqlite`, `video_segment_metrics.sqlite`) using Node 22 built-in `node:sqlite` with strictly parameterized queries.
   - Loads all 30 campaign briefs, 37 sample requests + ground truth (`sample_output.csv`), 500 scored requests (`marketing_requests.csv`), and serves creative image/video files through a path-confined media endpoint.

2. **Constraint Solver & Evidence Engine (`src/lib/optimizer.ts`)**
   - Enforces strict `as_of` reporting cutoffs across deliveries, outcome reports, secondary reports, ad limits, A/B tests, and video segments.
   - Handles all 3 primary objectives (`cost_per_outcome`, `max_confirmed_outcomes`, `net_value` with per-ad signed contributions and incentives), inclusive secondary guardrails (`<=` and `>=`), pending vs. confirmed zero outcomes, scope eligibility & `$0` caps, `ad_limits` (`max_spend_usd` and `remaining_capacity`), minimum outcome thresholds, and discrete single-block allocations.
   - Achieves **37 / 37 (100%) exact allocation match** against `sample_output.csv` and **500 / 500 PASS** on the scored rubric benchmark.

3. **Multimodal & Tool-Calling Gemini Agent (`src/server/agent.ts`)**
   - Uses `@google/genai` (`gemini-4-hydrogen`) strictly server-side.
   - Supports two execution modes:
     - **Full Tool-Calling Agent (`gemini_agent`)**: Multi-turn Gemini function calling across 5 tools (`get_campaign_brief`, `query_case_evidence`, `analyze_ab_tests`, `inspect_video_segments`, `compute_budget_allocation`), multimodal inline image creative inspection, structured JSON output (`responseSchema`), and deterministic constraint verification.
     - **Parallel Hybrid Multimodal (`gemini_hybrid`)**: Pre-fetches SQLite evidence and runs 1 structured multimodal `gemini-4-hydrogen` call per case for high-throughput concurrent batches.

4. **Concurrent Orchestrator (`src/lib/orchestrator.ts`)**
   - Bounded concurrency worker pool (`1–12` parallel workers).
   - **FIFO `AsyncMutex`**: Protects shared result maps, token accumulators, and disk output persistence against write races.
   - **`PerKeyLock`**: Prevents duplicate concurrent runs on the same `case_id` from overlapping or double-billing tokens.
   - **Exponential Backoff with Jitter**: Retries transient rate-limit / 5xx errors automatically and supports graceful `AbortSignal` cancellation.
   - **Atomic File Writes**: Writes deliverables to temporary files before atomic `fs.renameSync` to prevent partial/corrupted `output.csv` files.

5. **Whole-Agent Evaluator (`src/lib/evaluator.ts`)**
   - Audits every output plan across **Evidence** (cutoff compliance & valid `source_id`s), **Reasoning** (metric accuracy, secondary limit checks, A/B test coverage, proposed test cost math), and **Decision** (exact budget reconciliation, cap & guardrail compliance, sample ground-truth diffing).
   - Generates `evaluation/evaluation.md` and `evaluation/usage_report.md`.

## Quick Start & Reproducing `output.csv`

```bash
# Install dependencies
npm install

# Run unit tests (optimizer, concurrent orchestrator race-condition tests, evaluator & CSV contract)
npm test

# Run the interactive web application on port 3000
npm run dev

# Reproduce output.csv, evaluation/evaluation.md, and evaluation/usage_report.md via CLI
npx tsx src/cli/run_submission.ts --split=scored --concurrency=6 --mode=gemini_hybrid
```

Set `GEMINI_API_KEY` in your environment before executing live Gemini agent runs. Keep API keys and `.env` files out of `code.zip` submissions.
