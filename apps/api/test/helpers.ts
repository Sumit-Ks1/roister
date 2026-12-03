import { readFileSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadEnv, type Env } from "../src/config.js";
import type { AppContext } from "../src/context.js";
import { migrate } from "../src/db/migrate.js";
import { createDb, createPool, q1 } from "../src/db/pool.js";
import { Worker } from "../src/engine/worker.js";
import { LlmRouter, QuotaExhaustedError, type LlmRequest, type LlmResponse } from "../src/llm/router.js";

export const ROOT = join(__dirname, "..", "..", "..");
export const SAMPLE_CSV = readFileSync(join(ROOT, "samples", "roister_market_research_mixed.csv"));
export const SAMPLE_ICP = readFileSync(
  join(ROOT, "docs", "requirements", "Roister_ICP_v5_market_research_segment.pdf"),
);

let container: { getConnectionUri(): string; stop(): Promise<unknown> } | null = null;

/** TEST_DATABASE_URL (CI service container) or a throwaway Testcontainers Postgres. */
export async function startDatabase(): Promise<string> {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  container = await new PostgreSqlContainer("postgres:17-alpine").start();
  return container.getConnectionUri();
}

export async function stopDatabase(): Promise<void> {
  await container?.stop();
}

/** Mock router with optional per-call delay and injectable quota failures (for pause/crash/quota tests). */
export class TestRouter extends LlmRouter {
  delayMs = 0;
  quotaFailures = 0;
  /** Simulate a dead process: calls never return. */
  hang = false;
  calls = 0;
  override async call(req: LlmRequest): Promise<LlmResponse> {
    this.calls++;
    if (this.quotaFailures > 0 && ["company_fit", "title_fit"].includes(req.kind)) {
      this.quotaFailures--;
      throw new QuotaExhaustedError(new Date(Date.now() + 1000));
    }
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.hang) await new Promise<never>(() => undefined);
    return super.call(req);
  }
}

export interface TestHarness {
  ctx: AppContext;
  app: FastifyInstance;
  llm: TestRouter;
  worker: Worker;
  /** A fresh worker on the same database, like a newly booted instance. */
  newWorker(recheckSeconds?: number[]): Promise<Worker>;
  close(): Promise<void>;
}

export async function createHarness(
  url: string,
  overrides: Record<string, string> = {},
): Promise<TestHarness> {
  const env: Env = loadEnv({
    NODE_ENV: "test",
    DATABASE_URL: url,
    DB_SSL: "false",
    LLM_MOCK: "true",
    LOG_LEVEL: "silent",
    QUOTA_RETRY_SECONDS: "5",
    ...overrides,
  });
  await migrate(url, false);
  const log = pino({ level: "silent" });
  const pool = createPool(env);
  const llm = new TestRouter([], { mock: true, concurrency: env.LLM_CONCURRENCY, timeoutMs: 5_000, log });
  const ctx: AppContext = { env, pool, db: createDb(pool), llm, log, wake: () => undefined };
  // No post-boot rechecks by default: tests that rely on being woken must not pass by a timer.
  let worker = new Worker(ctx, []);
  ctx.wake = worker.wake;
  await worker.start();
  const app = await buildApp(ctx);
  await app.ready();
  return {
    ctx,
    app,
    llm,
    get worker() {
      return worker;
    },
    async newWorker(recheckSeconds: number[] = []) {
      worker = new Worker(ctx, recheckSeconds);
      ctx.wake = worker.wake;
      await worker.start();
      return worker;
    },
    async close() {
      await worker.stop();
      await app.close();
      await pool.end();
    },
  } as TestHarness;
}

export function multipart(
  filename: string,
  contentType: string,
  data: Buffer,
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----roister${Math.random().toString(16).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, data, tail]),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

export async function createCampaign(
  h: TestHarness,
  name: string,
  csv: Buffer = SAMPLE_CSV,
  opts: { start?: boolean; review?: boolean } = {},
): Promise<string> {
  const r = await h.app.inject({
    method: "POST",
    url: "/campaigns",
    payload: { name, reviewPromptsBeforeScoring: opts.review ?? false },
  });
  if (r.statusCode !== 201) throw new Error(`create failed: ${r.body}`);
  const id = r.json<{ id: string }>().id;
  const icp = multipart("icp.pdf", "application/pdf", SAMPLE_ICP);
  const ri = await h.app.inject({ method: "PUT", url: `/campaigns/${id}/icp`, ...icp });
  if (ri.statusCode !== 200) throw new Error(`icp upload failed: ${ri.body}`);
  const up = multipart("leads.csv", "text/csv", csv);
  const rc = await h.app.inject({ method: "PUT", url: `/campaigns/${id}/csv`, ...up });
  if (rc.statusCode !== 200) throw new Error(`csv upload failed: ${rc.body}`);
  if (opts.start !== false) {
    const rs = await h.app.inject({ method: "POST", url: `/campaigns/${id}/start` });
    if (rs.statusCode !== 200) throw new Error(`start failed: ${rs.body}`);
  }
  return id;
}

export async function waitFor<T>(
  fn: () => Promise<T | undefined | false | null>,
  timeoutMs = 60_000,
  everyMs = 100,
): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export async function waitForStatus(
  h: TestHarness,
  id: string,
  statuses: string[],
  timeoutMs = 90_000,
): Promise<string> {
  return waitFor(async () => {
    const r = await q1<{ status: string }>(h.ctx.pool, "SELECT status FROM campaigns WHERE id = $1", [id]);
    return r && statuses.includes(r.status) ? r.status : undefined;
  }, timeoutMs);
}

export async function counters(h: TestHarness, id: string): Promise<Record<string, number>> {
  const r = await q1<Record<string, number>>(
    h.ctx.pool,
    `SELECT total_rows, parse_errors, imported, blank_email, malformed_email, duplicate_email, after_preprocess,
            companies_total, company_fit_leads, company_no_fit_leads, titles_total, title_fit_leads, title_no_fit_leads,
            personal_email_dropped, domain_mismatch_dropped, final_qualified
     FROM campaigns WHERE id = $1`,
    [id],
  );
  return r!;
}
