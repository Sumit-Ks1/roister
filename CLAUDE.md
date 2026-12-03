# CLAUDE.md — working on roister

Lead-list qualification: CSV + ICP PDF → preprocessing → company fit → title fit → data checks → qualified export.
Requirements live in `docs/ROISTER_BUILD_PROMPT.md` (section numbers in code comments point there); design
decisions and their reasons in `DECISIONS.md`. Read both before changing pipeline behaviour.

## Layout

- `packages/core` — pure, unit-tested domain logic (email/domain/name cleaning, domain-match tiers, gates, ICP
  parser, prompt wrappers + output contracts, LLM output parsing, mock LLM). No I/O. Put new rules here first.
- `packages/shared` — DTOs, enums and zod request schemas shared by API and web.
- `apps/api` — Fastify + Postgres. `pipeline/` (import, preprocess, ICP, company/title fit, post checks, finalize),
  `engine/worker.ts` (job_batches queue), `llm/router.ts` (providers, rate limits, failover), `services/`, `routes/`.
  Migrations are embedded in `src/db/migrations.ts` and run at boot under an advisory lock — append, never edit.
- `apps/web` — Next.js App Router, client components + TanStack Query. All API calls go through `src/lib/api.ts`.
- `infra/keepalive-worker` — Cloudflare cron pinging `/healthz`. `scripts/` — large-CSV generator and load test.

## Commands

```sh
pnpm db:up                      # local Postgres 17 on :5433 (docker compose)
pnpm dev                        # api :4000 + web :3000 (set LLM_MOCK=true in .env to run without keys)
pnpm typecheck && pnpm lint && pnpm format:check
pnpm test:unit                  # packages/core
TEST_DATABASE_URL=postgres://roister:roister@localhost:5433/roister_test pnpm test:integration
                                # (without TEST_DATABASE_URL the tests start a Testcontainers Postgres)
pnpm gen:csv --rows 50000 && pnpm load-test --csv samples/large-50k.csv   # API must be running
```

## Rules that keep it correct

- Every stage is resumable: work is planned into `job_batches`; a batch's results and its `done` mark are written
  in ONE transaction. Never keep progress only in memory (Render restarts the instance at will).
- Set-based SQL over per-row loops; select only needed columns from `leads` (never `raw` in list endpoints).
- Text sorts over leads are expensive — prefer hash aggregates and indexed keyset pagination. After bulk loads,
  `ANALYZE leads` (import does) or the planner picks nested loops.
- LLM input is untrusted data: keep it inside the JSON data block of the fixed wrapper; validate outputs with the
  zod schemas in `core/llm-output.ts`. Bump `CONTRACT_VERSION` when a wrapper/contract changes (it is part of the
  cache key).
- The LLM cache key is canonical JSON (sorted keys) of the payload — keep payloads deterministic.
- `/healthz` must not touch the database (keep-alive target; Neon would never scale to zero).
- TS strict, no `any` without a comment. Conventional commits. No secrets in the repo (`.env*` are ignored).
- Windows note: the Bash tool mangles backslashes in heredocs / `node -e`; write scripts to files instead.
