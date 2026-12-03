# PLAN.md — roister Lead List Qualification

Source of truth: `docs/ROISTER_BUILD_PROMPT.md` (§ references below point to it) and
`docs/requirements/*.pdf`. Deadline: 4 Dec 2026 23:59 IST.

## Phase 1 — Scaffold

- [x] Read PDFs, wireframes, sample CSV (profiled: 337 rows, 49 cols, 114 blank, 6 malformed, 7 dup → 210)
- [x] Check current stable versions (Next 16, Fastify 5, Drizzle 0.45, csv-parse 7, zod 4, openai 7, vitest 5, TS 6.0 — TS 7 rejected, typescript-eslint caps <6.1)
- [x] pnpm workspace: `apps/web`, `apps/api`, `packages/core`, `packages/shared`, `infra/keepalive-worker`, `scripts`
- [x] tsconfig base (strict), ESLint flat config, Prettier, `.nvmrc`, `.gitignore`, `.env.example`s, `docker-compose.yml` (local Postgres)
- [x] Drizzle schema + SQL migrations (embedded, advisory-locked at boot), `/healthz`, `/readyz`
- [x] Next.js shell with sidebar
- [x] CI workflow (typecheck, lint, unit + integration with Postgres service)

## Phase 2 — packages/core (pure + unit tests)

email normalize/validate · personal-email · registrable domain + link-in-bio hosts · domain match tiers T1–T4 ·
first/last/company cleaners · column mapping · title normalize · ICP label parser + IcpJson zod · gates (size/region) ·
prompt wrappers/contracts/meta-prompts/template fallback · LLM output parser · CSV-injection-safe cell · mock LLM heuristics.

## Phase 3 — Import + preprocess + engine

- Streamed multipart → csv-parse → 1,000-row `unnest` inserts with backpressure; `import_errors`.
- Set-based preprocess (blank → malformed → dup via ROW_NUMBER).
- `job_batches` engine: claim with SKIP LOCKED, heartbeat, stale recovery, pause/resume/cancel/rerun, idle sleep w/o DB.
- Integration test: 337/114/6/7/210 + invariants.

## Phase 4 — ICP + prompts

unpdf extraction, label parser, LLM normalize (parser wins), meta-prompt generation, template fallback, versioned prompts, review gate.

## Phase 5 — LLM router + company fit + title fit

Providers from env (Gemini/Groq/OpenRouter, OpenAI-compatible), token buckets, header-aware backoff, failover,
circuit breaker, waiting_for_quota with in-memory 60 s retry, global cache, mock provider.
Company: unique companies, gates, cache, 20/batch, split-retry, error round. Title: unique title_norm, exact-match shortcut, 50/batch.

## Phase 6 — Post checks + finalize + export

Personal email + exception, domain tiers incl. batched LLM adjudication for T4, final_status, `final_leads` snapshot,
streamed CSV export (pg-query-stream → csv-stringify, BOM, injection-safe).

## Phase 7 — Frontend

Dashboard, create (validation, preview, progress), processing view (stepper, ETA, stats, log), overview, prompts
(edit/version/regenerate/rerun), files, leads (URL filters, drawer, export), settings, cold-start banner.

## Phase 8 — Hardening + docs + deploy

helmet, rate-limit, CORS allowlist, ADMIN_TOKEN; 30k load test; crash/resume tests; README, DECISIONS, CLAUDE.md;
render.yaml, keep-alive worker; deploy (needs user's Neon/Render/Vercel/LLM credentials).

## Status (3 Dec 2026)

- [x] Phases 1–7 implemented and tested (unit + integration, incl. crash/resume, pause/resume, cache, quota wait)
- [x] Phase 8: security middleware, 30k/50k load tests (local + 0.1-CPU container), streaming-import and
      storage tuning, README / DECISIONS / CLAUDE.md, render.yaml, keep-alive worker, CI
- [x] Publish the repository (public): https://github.com/Sumit-Ks1/roister, CI green
- [x] Deploy: Neon + Render (Singapore) https://roister-api.onrender.com, Vercel https://roister-sand.vercel.app
- [x] Real-LLM sanity run on the hosted stack (sample CSV + ICP: 337 → 210 → 6 qualified, 43 s, 0 errors)
- [x] Cloudflare keep-alive deployed (cron every 10 min, https://roister-keepalive.sumit127624.workers.dev)
- [x] Post-deploy checks on the hosted stack (10k-row campaign, real LLMs): a redeploy at batch 21/108 of company
      fit logged "Recovered 4 interrupted batch(es) after a restart" and continued; keep-alive worker answers 200.
      The first attempt found the deploy-overlap bug fixed in DECISIONS #35.
