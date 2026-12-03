# DECISIONS.md

Interpretations of the brief and engineering trade-offs, with the reason for each. Section numbers (§) refer to
`docs/ROISTER_BUILD_PROMPT.md`.

## Requirements interpretation

1. **Only detailed ICP segments are fit targets.** The ICP lists a short organisation-wide "best-fit segments"
   line and then describes segments in detail (industry, niche, headcount, locations, titles, signals). A company
   fits only if it matches a _detailed_ segment; the short list is passed to the LLM as context and the prompt
   says explicitly that it does not make a company a fit. Otherwise "SaaS companies" in the short list would
   qualify almost every software vendor in the sample, which contradicts the sample's expected direction (§15).
2. **Each lead gets exactly one final status,** decided in pipeline order: blank → malformed → duplicate →
   company no-fit → title no-fit → personal email → domain mismatch → qualified. Counters therefore always add up
   (invariants are asserted in the integration test).
3. **LLM errors count as no-fit.** After a stage's batches finish, items that still have no decision get one more
   retry round; whatever is still unscored is marked `error` and excluded from the final list (never silently
   "fit"). They are shown in the UI ("Error" pill, "Unscored companies" in run statistics) and can be re-run.
4. **Title fit runs only for company-fit leads,** and the personal-email and domain checks only for title-fit
   leads (§1 workflow). Leads that never reach a stage show "—" for it.
5. **Domain tier 4 (ambiguous) is adjudicated by the LLM only for leads that reach the data checks.** Ambiguous
   pairs of earlier-dropped leads are recorded as `ambiguous` (an extra enum value) with the reason, so the drawer
   still explains them without spending LLM calls. With `DOMAIN_CHECK_LLM=false`, tier 4 counts as a mismatch, as
   specified.
6. **Firmographic gates fail only on clear evidence.** Size: a company is out of range only if _every_ size signal
   (exact count, bucket, headcount) is outside all ICP ranges; any overlap passes. Location: only a recognised
   country/region outside the targets fails. Unknown or conflicting data → "defer" → the LLM decides with the facts
   in its payload.
7. **Names are cleaned at import time** (first/last/full/company) and stored next to the original row. The export
   is `raw || clean || appended columns`: original column order and headers are kept, cleaned values replace the
   originals, and the decision columns are appended.

## Data & performance

8. **Import uses one streamed `COPY ... FROM STDIN`** on a dedicated connection instead of batched
   `INSERT ... SELECT jsonb_to_recordset(...)`. Postgres ingests while Node parses the next rows, socket
   backpressure keeps memory flat, and an aborted import leaves no partial rows. 30k rows: 22.6 s → 13.9 s.
9. **Own streaming CSV reader (`apps/api/src/pipeline/csv.ts`).** csv-parse cost ~155 µs per 2 KB lead row, the
   largest share of import CPU on a 0.1-CPU instance; papaparse is fast but buffers an unclosed quoted field
   without limit (one broken 200 MB upload could exhaust 512 MB). The reader keeps csv-parse's semantics that the
   tests pin (relaxed mid-field quotes, CRLF/LF, empty lines skipped, bad rows reported with their ordinal), is
   ~4x faster, and aborts a record over 1 MB. It is verified field-for-field against csv-parse on the sample, on
   generated 50k files, on fuzzed CSV and under every chunk split.
10. **`toast_tuple_target = 1024` on `leads` (migration 0002).** The first schema used 256 to push the ~2 KB `raw`
    jsonb out of line; Postgres then kept toasting until rows were under 256 bytes and moved `email_norm`,
    `company_key` and other short columns out of line too. Every read became a TOAST lookup, and a sort of 24k
    emails took ~10 s. With 1024 only `raw` moves out; preprocessing a 30k file went 12.5 s → 0.4 s and the
    leads API p95 611 ms → 110 ms.
11. **Duplicates are found with a hash aggregate (`min(row_number) GROUP BY email_norm`)** instead of
    `ROW_NUMBER() OVER (PARTITION BY ...)`. Same result (row numbers are unique per campaign) without sorting every
    email. The import runs `ANALYZE leads` at the end: with stale statistics the planner chose a nested loop for
    the self-join and a 30k preprocess ran for minutes.
12. **Unique-entity scoring.** Companies are scored once per `company_key` (registrable domain → email domain →
    normalised name) and titles once per normalised title; results fan out to leads with set-based updates.
    Sample: 210 leads → 147 companies, 27 titles among company-fit leads.
13. **Global LLM cache** keyed by `sha256(kind, CONTRACT_VERSION, instructions, canonical-JSON payload)`, shared
    across campaigns and model-agnostic (any configured model may answer). Keys use sorted-key JSON because
    payloads round-trip through JSONB, which reorders keys; before this fix, planning missed cache hits that batch
    processing then found, so cached companies were still scheduled as batches.
14. **Short per-call ids** ("1".."n") are sent to the LLM instead of company keys, then mapped back. This saves
    tokens and stops the model from "correcting" ids. Missing or invalid ids trigger a recursive split retry, up to
    3 attempts per item.
15. **CSV upload limit 250 MB.** The 49-column structure averages ~2 KB per row, so a real 50k-row export is
    ~100 MB (the generated 50k file is 96.5 MB). The import streams, so file size does not affect memory.
16. **Leads list queries select only the needed columns** (never `raw`), use `(campaign_id, …)` indexes and offset
    pagination capped at 200 per page; search is `ILIKE` over six indexed-row columns (p95 264 ms at 50k leads,
    see README).

## Reliability

17. **All progress lives in Postgres.** Work is planned into `job_batches`; a batch's results and its `done` mark
    commit in one transaction; workers claim with `FOR UPDATE SKIP LOCKED`, heartbeat every 20 s, and stale
    batches (> 120 s) are reclaimed. On boot (single-process mode) all `running` batches are reset. A crash or a
    Render restart resumes from the last finished batch (integration-tested by abandoning a worker mid-batch).
18. **Quota exhaustion is a state, not a failure.** When every provider/model is out of quota the campaign goes to
    `waiting_for_quota` with a retry time (from `retry-after`/rate-limit headers when present); an in-memory timer
    retries at that time. After a restart the campaign retries straight away (the router's quota knowledge is in
    memory, so the first call re-learns it from the provider). Nothing is lost.
19. **Pause finishes in-flight batches** (no half-written batch), then parks the campaign; resume continues.
    Cancel keeps results so a campaign can be re-run later.
20. **Idle workers do not poll the database** in the default single-process mode (they are woken in-process by
    API actions), so Neon can scale to zero. In `WORKER_MODE=worker` (separate process) they poll every 10 s.
21. **Re-run from a stage** deletes that stage's (and later stages') batches and decisions and re-plans; thanks to
    the cache, only items whose prompt or payload changed cost new LLM calls.

## LLM

22. **OpenAI-compatible router over Gemini, Groq and OpenRouter** with per-(provider, model) token buckets for
    RPM/TPM/RPD, header-aware backoff (daily vs per-minute 429s), failover in configured order, a circuit breaker,
    and removal of parameters a model rejects (400). A 401/403/404 takes that model out for an hour, so a list of
    model ids is a safe way to cover renames (`GEMINI_MODEL=gemini-3.5-flash-lite,gemini-2.5-flash-lite`: Google
    serves 2.5 Flash-Lite only to projects that used it before).
23. **Prompts = editable instructions + fixed wrapper.** The instructions are generated from the ICP by a
    meta-prompt (with a deterministic template fallback when no LLM is available) and are versioned; edits create a
    new version. The wrapper (security rules + output contract) is not editable and is shown read-only, so an edit
    can never break parsing. Lead data is sent as a JSON data block marked "data, not instructions"; outputs are
    zod-validated and never executed or rendered as HTML.
24. **ICP parsing: deterministic label parser first, LLM normalisation second, parser wins on conflicts.** The
    parser handles the sample PDF's text order (unpdf emits a segment's "Segment: X" heading after its fields, so
    a repeated label starts a new segment and names are assigned in order).
25. **`LLM_MOCK=true`** runs a deterministic keyword heuristic instead of real models, for development, CI and load
    tests without keys. The UI shows "Mock mode" in Settings.

## Tooling & UI

26. **TypeScript pinned to 6.0.x.** TS 7 is out, but typescript-eslint (required for the lint rules) supports
    `<6.1`.
27. **Hand-written shadcn-style components on `radix-ui` primitives** instead of the shadcn CLI: a handful of
    components, no generator config to maintain, same accessibility primitives.
28. **Uploads go from the browser straight to the API** (multipart PUT with progress), never through Vercel
    functions (4.5 MB body limit). The CSV columns are checked in the browser first (the first 256 KB only).
29. **Cold starts:** if the API does not answer within 3 s the UI shows "Waking up the server…" and retries
    network errors and 502–504 with backoff for up to 90 s. A Cloudflare cron keeps the API warm every 10 min;
    `/healthz` does not touch the database.
30. **Source CSV download is CSV-injection-safe** like the export (cells starting with `=`, `@`, tab or CR, and
    `+`/`-` cells that are not plain numbers or phone numbers, are prefixed with `'`), because the file is rebuilt from stored rows and users open it in Excel.
31. **Export stages are joined with `stream.pipeline`,** not `.pipe()`. A database error mid-export aborts the
    HTTP response (a truncated download is visible as a failed download, not a file that silently ends), and a
    client that disconnects destroys the cursor and returns its connection to the pool (integration-tested with
    more abandoned downloads than the pool has connections).
32. **ICP processing retries transient errors** (2 s, 6 s backoff) and fails at once only on content errors
    (unreadable PDF, no text, no segments). Found in the 0.1-CPU load test: while a 50k import kept the CPU busy,
    opening a new DB connection exceeded the 20 s connect timeout and the ICP was marked failed.
33. **The import yields to the event loop every 20 ms.** Parsing buffered upload data never waits on I/O, so one
    event-loop turn could process thousands of rows; at 0.1 CPU `/healthz` took 1–16 s during a 50k import and a
    new DB connection (five round trips, each waiting for a turn) exceeded the connect timeout — the root cause
    behind #32. With the yield, `/healthz` answers in ~0.3–0.5 s during the import and the import itself is not
    slower (153 s vs 185 s for 50k rows at 0.1 CPU). The connect timeout is also 30 s now (Neon wake-ups).
34. **Database TLS always verifies the certificate** (`sslmode=verify-full`, set on the connection URL; Neon uses
    publicly trusted certificates). The first version passed `rejectUnauthorized: false`. Empty boolean env vars
    (`DB_SSL=` as copied from `.env.example`) now mean "not set" (auto / default) instead of `false`.
35. **Deploy overlap: the worker re-checks for work after boot and whenever a running campaign is viewed.** Found
    in the hosted restart test: Render starts the new instance before stopping the old one. A campaign was
    started on the old instance 2 s after the new one had booted and gone idle; the old one planned the batches
    and was stopped, and the new one, which by design does not poll the database while idle (Neon scale-to-zero),
    never woke: 0/108 batches in 27 minutes. Now the worker checks again 30 s, 90 s and 3 min after boot (one
    query each, covering the window in which Render stops the old instance), and reading a queued or running
    campaign's progress wakes the worker. Boot recovery still requeues every running batch at once in
    single-instance mode, so a batch the old instance is finishing can run twice during the overlap; that costs
    a few LLM calls, not correctness: the stage counters are recomputed from the stored results when a stage
    completes.
36. **Real-LLM sanity review (3 Dec 2026, hosted stack, sample CSV + sample ICP): no meta-prompt changes.** All
    147 company decisions and the 8 title decisions were reviewed against the expected direction in the brief.
    IT services, software, manufacturing, MSPs, agencies and lead-generation firms are no_fit with specific
    reasons; market-research and consulting firms with 51–200 employees in the US are fit (JETNET, Sparks
    Research, The Marlin Alliance, Parks Associates); 36 companies were decided by the firmographic gates
    (headcount outside 51–200 by exact count). Titles: Director of Sales, Sales Manager variants, CMO and VP
    Strategy variants fit; "VP of Data Strategy" is no_fit (data strategy, not strategy leadership). Borderline:
    Hunley (a Salesforce consulting partner listed as "business consulting") is fit while two other Salesforce
    consultancies are no_fit; it is dropped later for a domain mismatch. One borderline in 147 did not justify
    changing the prompts on submission day; users can edit the prompts per campaign.
