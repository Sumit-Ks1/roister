# roister — Lead List Qualification

Upload a lead list (CSV) and an Ideal Customer Profile (ICP, PDF). roister cleans the list, generates editable
qualification prompts from the ICP, scores every **unique** company and job title with an LLM, runs deterministic
data checks and gives you the final list of qualified leads to export: original columns, cleaned names, and the
reason for every decision.

**Hosted:** app <https://roister-sand.vercel.app> · API <https://roister-api.onrender.com/readyz> (free tier) · **Stack:** TypeScript · Next.js (Vercel) ·
Fastify (Render) · Postgres (Neon) + Drizzle · Gemini / Groq / OpenRouter · Cloudflare cron keep-alive

## Contents

- [Architecture](#architecture)
- [Pipeline stages](#pipeline-stages)
- [How it handles large datasets](#how-it-handles-large-datasets)
- [LLM throughput math](#llm-throughput-math)
- [Local setup](#local-setup)
- [Tests and load test](#tests-and-load-test)
- [Deployment](#deployment)
- [Environment variables](#environment-variables)
- [Known limitations](#known-limitations)

Design decisions and their reasons are in [DECISIONS.md](DECISIONS.md); conventions for contributors (and coding
agents) in [CLAUDE.md](CLAUDE.md).

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    W["Next.js app (Vercel)<br/>TanStack Query, URL-synced filters"]
  end
  subgraph Render["Render free web service (512 MB, 0.1 CPU)"]
    A["Fastify API<br/>zod-validated routes, helmet, rate limit, CORS allowlist"]
    J["In-process worker<br/>job_batches queue: claim with SKIP LOCKED, heartbeat, recovery"]
    R["LLM router<br/>token buckets per provider/model, failover, circuit breaker"]
  end
  DB[("Neon Postgres<br/>leads · job_batches · llm_cache · final_leads")]
  L1["Gemini"]
  L2["Groq"]
  L3["OpenRouter"]
  CF["Cloudflare Worker cron<br/>every 10 min"]

  W -- "JSON API, multipart PUT uploads (straight to Render, not via Vercel)" --> A
  A -- "streamed COPY, set-based SQL" --> DB
  A <--> J
  J --> DB
  J --> R
  R --> L1 & L2 & L3
  CF -- "GET /healthz (no DB)" --> A
```

| Path                     | What lives there                                                                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`          | Pure, unit-tested domain logic: email/domain/name cleaning, domain-match tiers, firmographic gates, ICP label parser, prompt wrappers and output contracts, mock LLM |
| `packages/shared`        | DTOs, enums and zod schemas shared by API and web                                                                                                                    |
| `apps/api`               | Fastify API, pipeline stages, job engine, LLM router, embedded SQL migrations (run at boot under an advisory lock)                                                   |
| `apps/web`               | Next.js App Router UI: dashboard, create flow, processing view, overview, prompts, files, leads, settings                                                            |
| `infra/keepalive-worker` | Cloudflare cron that pings `/healthz`                                                                                                                                |
| `scripts`                | `generate-large-csv.ts` (synthetic 30k/50k files) and `load-test.ts`                                                                                                 |

## Pipeline stages

Each lead ends with exactly one final status, decided in this order, so the counters always add up.

| #   | Stage               | How                                                                                                                                                                                                                                                                                                                            |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Create + upload** | Campaign name, ICP PDF and CSV. The browser checks the CSV's required columns from its first 256 KB, then uploads both files in parallel with progress.                                                                                                                                                                        |
| 2   | **Import**          | The CSV is streamed: own RFC 4180 reader → one `COPY leads FROM STDIN`. Names and emails are cleaned per row and stored next to the original row. Bad rows are reported with their line number.                                                                                                                                |
| 3   | **Preprocess**      | Set-based SQL: blank email → malformed email → duplicate email (first occurrence kept).                                                                                                                                                                                                                                        |
| 4   | **ICP → prompts**   | Runs in parallel with 2–3. PDF text → deterministic label parser, then LLM normalisation (the parser wins on conflicts) → meta-prompt generates the company-fit and title-fit instructions. Template fallback without an LLM. The prompts are editable and versioned; an optional review gate waits for approval.              |
| 5   | **Company fit**     | Once per **unique company** (registrable domain → email domain → normalised name). Deterministic size/location gates reject clear misfits for free; then cache; then LLM batches of 20.                                                                                                                                        |
| 6   | **Title fit**       | Only for company-fit leads, once per **unique normalised title**. Exact title matches from the ICP skip the LLM; the rest go in batches of 50.                                                                                                                                                                                 |
| 7   | **Data checks**     | Only for title-fit leads, in batches of 2,000: personal-email domains, then email domain vs company website (tiers 1–3 decide; ambiguous tier 4 goes to a batched LLM check, or counts as a mismatch with `DOMAIN_CHECK_LLM=false`).                                                                                           |
| 8   | **Finalize**        | Qualified leads are snapshotted into `final_leads` with their export row.                                                                                                                                                                                                                                                      |
| 9   | **Export**          | Streamed CSV: original columns in their original order, cleaned names, plus Company Fit, Company Fit Reason, Matched Segment, Title Fit, Title Tier, Title Fit Reason, Domain Check and Final Status. CSV-injection-safe, with a UTF-8 BOM for Excel. Qualified only (default), the current filter, a selection, or all leads. |

Pause finishes in-flight batches, then parks the campaign. Resume continues; cancel keeps the results; re-run from a
stage re-plans only that stage onward (unchanged items come from the cache).

## How it handles large datasets

The constraint that shapes everything is a Render free instance: 512 MB RAM, 0.1 CPU, restarted at any time.

- **Streaming import, flat memory.** The upload is never buffered. A small CSV reader
  ([csv.ts](apps/api/src/pipeline/csv.ts)) about 4× faster than csv-parse feeds rows into a single
  `COPY ... FROM STDIN` on a dedicated connection. Socket backpressure means Postgres ingests while Node parses
  the next rows, and an aborted import leaves no partial rows. A single record over 1 MB aborts the upload, so a
  broken quote cannot exhaust memory.
- **Set-based SQL, never per-row loops.** Preprocessing is three `UPDATE`s. Duplicates come from a hash aggregate
  (`min(row_number) GROUP BY email_norm`), not a sort. The import ends with `ANALYZE leads` so the planner has
  real statistics. Results fan out from companies and titles to leads with set-based updates; data checks use
  `UPDATE ... FROM unnest(...)` in batches of 2,000.
- **Storage tuned for the hot path.** Each row's ~2 KB original `raw` jsonb is stored out of line
  (`toast_tuple_target = 1024`), so the short columns that filters, sorts and counts read stay inline. With
  the first setting (256), even `email_norm` was toasted and a 30k preprocess took 12.5 s instead of 0.4 s.
- **Unique-entity dedup.** The LLM sees each company and each title once, however many leads share it. 50k
  leads → 14,357 companies and 111 titles.
- **Deterministic gates before the LLM.** Size and location rules reject companies only on clear evidence (26% of
  the companies in the 50k test); anything unclear goes to the LLM with the facts.
- **Batching + short ids.** 20 companies or 50 titles per call, keyed "1".."n" to save tokens. Missing or invalid
  answers trigger a split retry.
- **Global cache.** `sha256(kind, contract version, instructions, canonical JSON payload)` is shared across
  campaigns: re-running or re-uploading a list costs no LLM calls for unchanged items (integration-tested: a
  second identical campaign makes 0 calls).
- **Rate-limit-aware router.** Token buckets per provider and model for RPM, TPM and RPD; `retry-after`-aware
  backoff; failover in configured order; a circuit breaker. When every quota is exhausted the campaign shows
  `waiting_for_quota` and continues by itself.
- **Resumable batch queue.** All work is planned into `job_batches`. A batch's results and its `done` mark commit
  in one transaction, workers claim with `FOR UPDATE SKIP LOCKED`, and stale batches are reclaimed. A restart
  continues from the last finished batch (integration-tested by abandoning a worker mid-batch).
- **Cursor-streamed export.** `pg-query-stream` (500 rows per fetch) → csv-stringify → HTTP response, with the
  stages joined by `stream.pipeline`. A client that disconnects mid-download releases its connection
  (integration-tested).
- **Cheap reads.** The leads list selects only the columns it shows (never `raw`), uses `(campaign_id, …)` indexes,
  and caps pages at 200 rows.

### Measured timings

Synthetic files from `pnpm gen:csv` (same 49 columns; ~1 company per 3 leads with Zipf-like reuse; ~15% blank
emails, 1.5% malformed, 2% duplicates, 3% personal, 2% domain mismatches; 2 KB per row). Mock LLM (deterministic
heuristic, no network) with an empty LLM cache, so this measures roister itself, not provider quotas. The API
is the production build (`NODE_ENV=production`, `--max-old-space-size=384`) against Postgres 17 in Docker.

| Metric                                                 | 30k rows (57.7 MB), full CPU                         | 50k rows (96.5 MB), full CPU                           | 50k rows, **0.1 CPU / 512 MB** |
| ------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------ | ------------------------------ |
| Upload + streamed import                               | 10.1 s                                               | 16.1 s                                                 | 160.1 s (server-side 152.9 s)  |
| Preprocess (blank, malformed, duplicates)              | 0.4 s                                                | 0.7 s                                                  | 3.7 s                          |
| After cleaning                                         | 24,377 (blank 4,561 · malformed 427 · duplicate 635) | 40,790 (blank 7,457 · malformed 707 · duplicate 1,046) | same                           |
| Unique companies / titles                              | 8,655 / 111                                          | 14,357 / 111                                           | same                           |
| Processing after import (mock LLM), start → final list | 20.4 s                                               | 36.9 s                                                 | 369.1 s                        |
| Final qualified                                        | 6,158                                                | 10,311                                                 | 10,311                         |
| Leads API, 100 requests (filters, deep pages, search)  | p50 55 ms · p95 101 ms                               | p50 92 ms · p95 219 ms                                 | p50 83 ms · p95 228 ms         |
| Export qualified (streamed)                            | 12.9 MB in 1.1 s                                     | 21.7 MB in 2.0 s                                       | 21.7 MB in 24.1 s              |
| Export all leads (streamed)                            | 60.3 MB in 8.6 s                                     | 100.9 MB in 16.2 s                                     | 100.9 MB in 99.6 s             |
| Peak API RSS                                           | 154 MB                                               | 159 MB                                                 | 207 MB                         |

"Full CPU" is one Node process on a laptop. "0.1 CPU / 512 MB" is the same production image in Docker with
`--cpus=0.1 --memory=512m`, a hard CPU quota that emulates a Render free instance. Postgres runs in Docker on
the same machine in both cases. With the mock LLM, the processing stages are CPU-bound (the heuristic runs in
the API); with real models they are bound by provider quotas instead (next section).

Against the targets in the brief:

- **RSS < 300 MB:** met. Peak 159 MB at full CPU, 207 MB at 0.1 CPU. Memory does not grow with file size: the
  upload, the import and the exports are streams.
- **Leads API p95 < 300 ms at 50k leads:** met (219 ms at full CPU, 228 ms at 0.1 CPU; the work is in Postgres).
- **Export of 50k rows streams with flat memory:** met (100 MB export, RSS unchanged).
- **Import + preprocess 50k rows in < 90 s on 0.1 CPU: met at full CPU (17 s), not met under a hard 0.1-CPU
  quota (157 s).** Preprocessing takes seconds because it runs in Postgres. The import itself is CPU-bound in
  the API: reading, cleaning and encoding 50k rows of 2 KB costs ~15 CPU-seconds, which takes ~150 s at a tenth
  of a core. The import went from 341 s (csv-parse + COPY) to 217 s (own CSV reader) to 153 s (no extra copy
  of each row; regular yields so the API stays responsive during an import). See
  [Known limitations](#known-limitations) for the next step.
- **Responsiveness during a 0.1-CPU import:** the import yields to the event loop every 20 ms. Before that,
  `/healthz` took 1–16 s during a large import, and opening a new DB connection could exceed its timeout. Now
  `/healthz` answers in ~0.3–0.5 s and the ICP/prompt step finishes in seconds alongside the import.

### Hosted run with real LLMs

The sample list (`samples/roister_market_research_mixed.csv`) and the sample ICP, run end to end on the hosted
stack (Render free + Neon, both Singapore) with real models on 3 Dec 2026, using
`pnpm load-test --api https://roister-api.onrender.com --csv samples/roister_market_research_mixed.csv`:

| Metric                    | Result                                                                    |
| ------------------------- | ------------------------------------------------------------------------- |
| Rows                      | 337 → 210 after cleaning (blank 114, malformed 6, duplicate 7)            |
| Upload + import           | 3.3 s (server-side 0.7 s)                                                 |
| Full pipeline             | 43.0 s (company fit done at 9.4 s, title fit at 40.4 s)                   |
| Unique companies / titles | 147 / 8, all scored, 0 errors                                             |
| LLM calls                 | 12 (Gemini 3.5 Flash-Lite), 46k tokens in / 7k out, 36 decisions by gates |
| Company fit               | 8 leads fit; the rest are not market-research firms (each with a reason)  |
| Final qualified           | 6 (1 title no-fit, 1 domain mismatch)                                     |
| Leads API latency         | p50 109 ms · p95 188 ms (measured from a laptop outside the region)       |
| Exports                   | qualified 6 rows in 0.1 s · all 337 rows in 0.9 s                         |
| Peak API RSS              | 125 MB                                                                    |

20 items came back missing or invalid in a batch answer and were re-asked in smaller batches; all succeeded.

## LLM throughput math

With free tiers, provider quotas set the speed of stages 5–7, not roister's code. The number of LLM calls is:

```
company calls = (unique companies − gated − cached) ÷ COMPANY_BATCH_SIZE (20)
title calls   = (unique titles among company-fit leads − exact matches − cached) ÷ TITLE_BATCH_SIZE (50)
time          ≈ calls ÷ combined RPM, as long as the daily quotas (RPD, TPD) last
```

A company call carries ~6k input tokens (instructions + 20 compact company records) and up to ~1.6k output
tokens, so ~7k tokens per call.

| Provider (free tier, as configured)                    | Limits                                           | Company calls per minute                | Company calls per day              |
| ------------------------------------------------------ | ------------------------------------------------ | --------------------------------------- | ---------------------------------- |
| Gemini `gemini-3.5-flash-lite`                         | 15 RPM · 250k TPM · 500 RPD                      | 15                                      | 500                                |
| Groq `gpt-oss-120b` + `gpt-oss-20b` (limits per model) | 30 RPM · **8k TPM** · 1k RPD · **200k TPD** each | ~2 (TPM-bound)                          | ~57 (TPD-bound)                    |
| OpenRouter `gpt-oss-20b:free`                          | 20 RPM · 50 RPD                                  | 20                                      | 50                                 |
| **Together**                                           |                                                  | ~37 for the first few minutes, then ~17 | **~600 ≈ 12,000 unique companies** |

**Sample file** (337 rows): 147 unique companies, 36 rejected by the gates → 111 → **6 company calls**; 1 title call;
plus ICP normalisation and two prompt generations → ~10 calls, well under a minute.

**50k file:** 14,357 unique companies, 3,704 gated → 10,653 → **533 company calls** + 3 title calls + a few
domain-check calls. That fits in one day's free quota and takes **~30–35 min** at the combined rate. Without
dedup and gates it would be 40,790 leads ÷ 20 = **2,040 calls**, 3.8× as many and more than three days of free
quota. A larger file, or a second big file the same day, runs until the daily quotas are used up; the campaign
then shows **waiting for quota** with the retry time and continues when the quota resets. Nothing is lost or
re-scored, because finished batches are committed and cached. Re-running a campaign with unchanged prompts costs
**0** calls.

To go faster, add models (each `*_MODEL` entry has its own limits), add keys on a paid tier, or raise
`COMPANY_BATCH_SIZE` (fewer, larger calls). Set the `*_RPM/_TPM/_RPD` variables to the provider's current limits.

## Local setup

Prerequisites: Node 22 (`.nvmrc`), pnpm 10 (`corepack enable`), Docker (for local Postgres).

```sh
pnpm install
cp .env.example .env              # LLM_MOCK=true runs without any key; add keys and set false for real models
pnpm db:up                        # Postgres 17 on localhost:5433
pnpm db:migrate                   # optional: the API also migrates at boot
pnpm dev                          # API on :4000 + web on :3000
```

Open http://localhost:3000, click **New campaign**, and upload `samples/roister_market_research_mixed.csv` with
`docs/requirements/Roister_ICP_v5_market_research_segment.pdf`.

- **`LLM_MOCK=true`** replaces the LLMs with a deterministic keyword heuristic, for development, CI and load tests.
  Settings shows "Mock mode". Results are plausible but not real qualification.
- **Real models:** set at least one of `GEMINI_API_KEY` (Google AI Studio), `GROQ_API_KEY` (console.groq.com),
  `OPENROUTER_API_KEY`, and `LLM_MOCK=false`.
- The web app calls `http://localhost:4000` by default. To change it, set `NEXT_PUBLIC_API_URL` in
  `apps/web/.env.local`.

## Tests and load test

```sh
pnpm typecheck && pnpm lint && pnpm format:check
pnpm test:unit                    # packages/core: cleaning rules, domain tiers, gates, ICP parser, contracts
TEST_DATABASE_URL=postgres://roister:roister@localhost:5433/roister_test pnpm test:integration
                                  # without TEST_DATABASE_URL, Testcontainers starts a Postgres
```

The integration tests run the full pipeline on the sample CSV (337 rows → 114 blank, 6 malformed, 7 duplicates → 210) and check every counter invariant. They also cover crash recovery mid-batch, pause/resume, re-run, the
global cache, quota waiting, CSV edge cases, the abandoned export and the API routes. CI (GitHub Actions) runs
all of it against a Postgres service, then builds both apps and runs `pnpm audit`.

Load test (the API must be running; use the production build for representative numbers):

```sh
pnpm gen:csv --rows 50000                       # → samples/large-50k.csv (git-ignored)
pnpm --filter api build
NODE_ENV=production node --env-file=apps/api/.env apps/api/dist/server.js
pnpm load-test --csv samples/large-50k.csv      # prints the markdown table used above
```

## Deployment

All free tiers. Deploy the API first; the web app needs its URL.

1. **Neon.** Create a project in the region that matches Render (`render.yaml` uses Singapore → AWS Asia Pacific 1, ap-southeast-1). Copy the **pooled**
   connection string (`DATABASE_URL`) and the **direct** one (`DATABASE_URL_UNPOOLED`, used for migrations).
   Leave scale-to-zero on.
2. **Render.** Dashboard → New → **Blueprint** → this repo. [render.yaml](render.yaml) defines one free web
   service: install only the API's workspace packages, build with tsup, start `node apps/api/dist/server.js`,
   health check `/healthz`, `NODE_OPTIONS=--max-old-space-size=384`. Enter the secrets it prompts for:
   `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `WEB_ORIGIN`, `GEMINI_API_KEY`, `GROQ_API_KEY`,
   `OPENROUTER_API_KEY` and, if you want one, `ADMIN_TOKEN`. Migrations run at boot under an advisory lock (the
   free plan has no pre-deploy step). Keep this the only free service in the workspace: 750 instance-hours a month
   cover one service running 24/7.
3. **Vercel.** Import the repo with Root Directory **`apps/web`**. Set
   `NEXT_PUBLIC_API_URL=https://<service>.onrender.com`, deploy, and put the Vercel URL into the API's
   `WEB_ORIGIN`. Preview URLs match `WEB_ORIGIN_REGEX`.
4. **Keep-alive.** In `infra/keepalive-worker`, set `API_URL` in `wrangler.toml`, then `pnpm dlx wrangler@4 deploy`.
   The cron pings `/healthz` every 10 minutes so the free instance does not sleep (it sleeps after 15 idle
   minutes). `/healthz` never touches the database, so Neon can still scale to zero. Backup: a cron-job.org or
   UptimeRobot monitor on `https://<service>.onrender.com/healthz` every 10 minutes.
5. **Check.** Upload the sample: it completes, and export, pause and resume work. Restart the Render service
   mid-run: the campaign resumes. The keep-alive requests appear in the Render logs every 10 minutes.

## Environment variables

API variables are documented in [apps/api/.env.example](apps/api/.env.example) and the web app's in
[apps/web/.env.example](apps/web/.env.example). For local development, the root `.env` (from
[.env.example](.env.example)) is enough. Numeric pipeline defaults can also be changed at runtime in Settings.

| Variable                                                          | Default                               | Purpose                                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                    | local Docker URL                      | Postgres for app queries (Neon: pooled string)                                                                    |
| `DATABASE_URL_UNPOOLED`                                           | empty                                 | Direct string for migrations (Neon); falls back to `DATABASE_URL`                                                 |
| `DB_POOL_MAX`                                                     | `5`                                   | Pool size                                                                                                         |
| `DB_SSL`                                                          | auto                                  | Force SSL on/off (on automatically for Neon or `sslmode=require`)                                                 |
| `PORT`, `NODE_ENV`, `LOG_LEVEL`                                   | `4000`, `development`, `info`         | Server basics                                                                                                     |
| `WEB_ORIGIN`                                                      | `http://localhost:3000`               | Comma-separated CORS allowlist (Vercel production URL)                                                            |
| `WEB_ORIGIN_REGEX`                                                | Vercel previews                       | Extra CORS origins by regex                                                                                       |
| `ADMIN_TOKEN`                                                     | empty                                 | If set, deleting campaigns and changing settings need `Authorization: Bearer <token>` (enter it once in Settings) |
| `WORKER_MODE`                                                     | `all`                                 | `all` = API + in-process worker; `api` or `worker` to run them as separate processes                              |
| `LLM_MOCK`                                                        | `false`                               | Deterministic heuristic instead of real LLMs (dev/CI/load tests)                                                  |
| `LLM_PROVIDERS`                                                   | `gemini,groq,openrouter`              | Failover order                                                                                                    |
| `LLM_CONCURRENCY`                                                 | `4`                                   | Concurrent LLM requests                                                                                           |
| `LLM_TIMEOUT_MS`                                                  | `45000`                               | Per-request timeout                                                                                               |
| `<P>_API_KEY`                                                     | empty                                 | Provider key (`GEMINI`, `GROQ`, `OPENROUTER`); a provider without a key is skipped                                |
| `<P>_BASE_URL`                                                    | provider's OpenAI-compatible endpoint |                                                                                                                   |
| `<P>_MODEL`                                                       | see `.env.example`                    | Comma-separated model ids, each with its own limits                                                               |
| `<P>_RPM`, `<P>_TPM`, `<P>_RPD`                                   | free-tier numbers                     | Rate limits the router enforces per model                                                                         |
| `<P>_REASONING_EFFORT`, `<P>_JSON_MODE`                           | provider-specific                     | Optional request parameters                                                                                       |
| `COMPANY_BATCH_SIZE`, `TITLE_BATCH_SIZE`, `POST_CHECK_BATCH_SIZE` | `20`, `50`, `2000`                    | Batch sizes                                                                                                       |
| `GATES_ENABLED`                                                   | `true`                                | Deterministic size/location gates before the LLM                                                                  |
| `DOMAIN_CHECK_LLM`                                                | `true`                                | LLM adjudication of ambiguous email/website domain pairs (otherwise a mismatch)                                   |
| `REVIEW_PROMPTS_DEFAULT`                                          | `false`                               | New campaigns wait for prompt approval before scoring                                                             |
| `QUOTA_RETRY_SECONDS`                                             | `60`                                  | Retry interval while every quota is exhausted                                                                     |
| `STALE_BATCH_SECONDS`                                             | `120`                                 | A running batch without a heartbeat for this long is requeued                                                     |
| `NEXT_PUBLIC_API_URL` (web)                                       | `http://localhost:4000`               | API base URL, inlined at build time                                                                               |

## Known limitations

- **LLM throughput on free tiers.** About 12,000 unique companies a day across the three free providers (see
  [the math](#llm-throughput-math)). Larger lists finish over several days in `waiting_for_quota`, unattended.
- **Import CPU on a hard 0.1-CPU quota.** A 50k-row, 100 MB file takes about 2.5 minutes to import on
  a strict tenth of a core (target: 90 s). Next step if it matters: `COPY` the raw lines and do the cleaning in
  SQL, so Postgres does the work instead of the API's CPU budget.
- **Cold starts.** A free Render instance sleeps after 15 idle minutes. The keep-alive cron prevents that, but
  after a deploy or restart the first request can take 30–60 s. The UI shows "Waking up the server…" and retries.
  Running campaigns resume by themselves.
- **One instance.** The free plan runs one API process with its worker. `WORKER_MODE=api` / `worker` and the
  `SKIP LOCKED` queue are ready for separate worker processes, but that needs a paid plan.
- **Mock mode is not qualification.** `LLM_MOCK=true` is for development and load tests only.
- **No user accounts.** The demo is open; `ADMIN_TOKEN` protects destructive actions and settings only.

## License

[MIT](LICENSE)
