# AdPulse Orchestrate — Campaign Budget Agent & Evaluation Suite

A full-stack multimodal AI campaign budget orchestrator, race-condition-free concurrent execution engine, and whole-agent evaluator built for the **HackerRank Orchestrate – December 2026 ("Are the Campaigns Working?")** challenge.

## Architecture Overview

1. **SQLite & Media Repository (`src/server/dataset.ts`)**
   - Reads all 8 read-only SQLite databases (`ads.sqlite`, `case_scopes.sqlite`, `delivery_report.sqlite`, `outcome_reports.sqlite`, `secondary_reports.sqlite`, `ad_limits.sqlite`, `ab_tests.sqlite`, `video_segment_metrics.sqlite`) via Node 22 built-in `node:sqlite` using strictly parameterized queries.
   - Automatically locates the dataset directory via `DATASET_DIR`, `./dataset`, or `./dataset_repo/dataset`.
   - Loads all 30 campaign briefs, 37 worked sample requests (`sample_marketing_requests.csv` + `sample_output.csv`), 500 scored requests (`marketing_requests.csv`), and serves creative image/video assets through a path-confined route.

2. **Constraint Solver & Evidence Engine (`src/lib/optimizer.ts`)**
   - Enforces strict `as_of` reporting cutoffs across deliveries, outcome snapshots, secondary metrics, ad limits, A/B tests, and video segments.
   - Supports all 3 primary objectives (`cost_per_outcome`, `max_confirmed_outcomes`, `net_value` with per-ad signed contribution terms and incentives), inclusive secondary guardrails (`<=` and `>=`), pending vs. confirmed zero outcomes, scope eligibility & `$0` caps, `ad_limits` (`max_spend_usd` and `remaining_capacity`), minimum outcome thresholds, and discrete single-block allocations.
   - Verified at **37 / 37 (100%) exact allocation match** against `sample_output.csv`.

3. **Multimodal & Tool-Calling Gemini Agent (`src/server/agent.ts`)**
   - Uses `@google/genai` strictly server-side with `process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'` (a real public Gemini API model that works with any standard Gemini API key; override via `GEMINI_MODEL` if desired).
   - Inspects attached campaign image creatives via multimodal `inlineData`, queries SQLite tools (`get_campaign_brief`, `query_case_evidence`, `analyze_ab_tests`, `inspect_video_segments`, `compute_budget_allocation`), synthesizes structured JSON matching `output_json.md`, and runs a deterministic guardrail audit on every output before persisting.
   - **How comparisons are used**: Completed A/B tests visible by `as_of` are pooled across deliveries per arm, evaluated against both primary and secondary metrics, and checked for multi-variable confounding before crediting a single creative element. When unallocated budget remains or an edit is warranted (e.g., high-intent late video segments or confounded tests), the agent proposes an isolated single-variable follow-up A/B test with budget and deadline feasibility fields.

4. **Concurrent Job Orchestrator (`src/lib/orchestrator.ts`)**
   - Bounded concurrency worker pool (`1–24` parallel workers).
   - **FIFO `AsyncMutex`**: Serializes shared ledger updates, checkpoint appends, and report writes with zero race conditions.
   - **`PerKeyLock`**: Prevents overlapping concurrent runs for identical `case_id`s.
   - **Exponential Backoff with Jitter**: Retries transient `429`/`5xx`/network errors cleanly and supports graceful `AbortSignal` cancellation plus crash-safe JSONL checkpoint resume.

5. **Whole-Agent Evaluator (`src/lib/evaluator.ts`)**
   - Audits every scored case across **Evidence** (cutoff compliance & SQLite source ID validity), **Reasoning** (metric accuracy, secondary limit checks, A/B test coverage, proposed test budget math), and **Decision** (exact budget reconciliation, zero guardrail/cap breaches, eligibility compliance).
   - Emits `evaluation/evaluation.md` (one verdict per scored case), `evaluation/usage_report.md` (provider, model calls, input/output/total tokens, averages, and estimated costs), and `evaluation/traces/scored_traces.json`.

## Setup & Reproduction

Requires **Node.js 22+** (for built-in `node:sqlite` and `node:test`).

```bash
# 1. Install dependencies (use --legacy-peer-deps due to Vite 8 / esbuild peer ranges)
npm install --legacy-peer-deps

# 2. Configure your Gemini API key (never commit .env files)
export GEMINI_API_KEY="YOUR_KEY_HERE"
# Optional: override the default model (defaults to gemini-3.5-flash-lite)
# export GEMINI_MODEL="gemini-3.5-flash-lite"

# 3. Run the unit test suite (optimizer, 37/37 sample ground truth, concurrency & race-condition tests, evaluator & CSV contract)
npm test

# 4. Reproduce the full 500-row output.csv, evaluation/evaluation.md, evaluation/usage_report.md, and evaluation/traces/scored_traces.json
npx tsx src/cli/run_submission.ts --split=scored --batch-size=10 --concurrency=3 --rpm=12 --mode=gemini_hybrid --dataset=./dataset

# 5. Launch the interactive web dashboard on http://localhost:3000
npm run dev
```

## Model Costs & Nondeterminism

- Live calls use `gemini-3.5-flash-lite` with structured `responseSchema` JSON output and multimodal image inspection on visual-creative cases. Exact token counts and estimated costs for the submitted 500-case run are recorded in `evaluation/usage_report.md`.
- While natural-language phrasing in `rationale`, `creative_recommendations_json`, and `comparisons_json` can vary slightly across LLM runs, all numeric allocations, budget reconciliations (`allocations + unallocated == budget_usd`), cutoff filters, and secondary guardrails are verified against the deterministic SQLite constraint engine so decisions remain consistent and compliant across re-runs.
