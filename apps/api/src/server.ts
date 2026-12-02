import pino from "pino";
import { buildApp } from "./app.js";
import { loadEnv, loadProviders } from "./config.js";
import type { AppContext } from "./context.js";
import { migrate } from "./db/migrate.js";
import { createDb, createPool, needsSsl } from "./db/pool.js";
import { Worker } from "./engine/worker.js";
import { LlmRouter } from "./llm/router.js";

async function main(): Promise<void> {
  const env = loadEnv();
  const log = pino({
    level: env.LOG_LEVEL,
    redact: { paths: ["req.headers.authorization", "*.email", "*.apiKey"], remove: true },
    ...(env.isProd
      ? {}
      : { transport: { target: "pino-pretty", options: { singleLine: true, translateTime: "HH:MM:ss" } } }),
  });

  const migrationUrl = env.DATABASE_URL_UNPOOLED || env.DATABASE_URL;
  const version = await migrate(migrationUrl, needsSsl(migrationUrl, env.DB_SSL), (m) => log.info(m));
  log.info({ version }, "database migrated");

  const pool = createPool(env);
  const providers = loadProviders(env);
  const llm = new LlmRouter(providers, {
    mock: env.llmMock,
    concurrency: env.LLM_CONCURRENCY,
    timeoutMs: env.LLM_TIMEOUT_MS,
    log,
  });
  if (!llm.hasProviders)
    log.warn(
      "No LLM provider configured: prompts fall back to ICP templates and scoring will wait for quota",
    );
  if (env.llmMock)
    log.warn("LLM_MOCK=true: using the deterministic keyword heuristic instead of a real model");

  const ctx: AppContext = { env, pool, db: createDb(pool), llm, log, wake: () => undefined };
  let worker: Worker | null = null;
  if (env.WORKER_MODE !== "api") {
    worker = new Worker(ctx);
    ctx.wake = worker.wake;
  }

  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  if (env.WORKER_MODE !== "worker") {
    app = await buildApp(ctx);
    await app.listen({ port: env.PORT, host: env.HOST });
  }
  if (worker) await worker.start();
  log.info(
    {
      mode: env.WORKER_MODE,
      providers: llm
        .status()
        .filter((p) => p.configured)
        .map((p) => p.name),
    },
    "roister api ready",
  );

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log.info({ signal }, "shutting down");
    const force = setTimeout(() => process.exit(1), 25_000);
    force.unref();
    await app?.close().catch(() => undefined);
    await worker?.stop().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
