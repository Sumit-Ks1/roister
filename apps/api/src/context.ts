import type pg from "pg";
import type { Logger } from "pino";
import type { Env } from "./config.js";
import type { Db } from "./db/pool.js";
import type { LlmRouter } from "./llm/router.js";

/** Everything a pipeline stage or route needs. Created once in server.ts (or per test). */
export interface AppContext {
  env: Env;
  pool: pg.Pool;
  db: Db;
  llm: LlmRouter;
  log: Logger;
  /** Wake the in-process worker (no-op when WORKER_MODE=api). */
  wake: () => void;
}
