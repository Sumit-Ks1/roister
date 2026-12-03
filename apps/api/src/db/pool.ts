import pg from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Env } from "../config.js";
import * as schema from "./schema.js";

// int8 (bigserial ids, count(*)) -> JS number. Lead ids stay far below 2^53.
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10));
// numeric -> number (sums in counters)
pg.types.setTypeParser(1700, (v) => Number.parseFloat(v));

export type Db = NodePgDatabase<typeof schema>;

export function needsSsl(url: string, flag: boolean | undefined): boolean {
  if (flag !== undefined) return flag;
  return /sslmode=require|neon\.tech/.test(url);
}

export function createPool(env: Env, url = env.DATABASE_URL, max = env.DB_POOL_MAX): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 30_000, // generous: a Neon wake-up or a busy 0.1-CPU instance can be slow to connect
    keepAlive: true,
    ssl: needsSsl(url, env.DB_SSL) ? { rejectUnauthorized: false } : undefined,
    application_name: "roister-api",
  });
  // An idle client error (e.g. Neon scale-to-zero closing the socket) must not crash the process.
  pool.on("error", () => undefined);
  return pool;
}

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}

/** Typed query helper for hand-written, parameterised SQL. */
export async function q<T extends pg.QueryResultRow = Record<string, unknown>>(
  client: pg.Pool | pg.PoolClient,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const r = await client.query<T>(text, params);
  return r.rows;
}

export async function q1<T extends pg.QueryResultRow = Record<string, unknown>>(
  client: pg.Pool | pg.PoolClient,
  text: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  const r = await client.query<T>(text, params);
  return r.rows[0];
}

export async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
