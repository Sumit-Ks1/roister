import pg from "pg";
import { MIGRATIONS } from "./migrations.js";
import { dbUrl } from "./pool.js";

const LOCK_KEY = 727_001; // arbitrary app-wide advisory lock id

/**
 * Apply pending migrations under a session advisory lock so concurrent instances cannot race.
 * Uses the unpooled connection string when given (Neon's pooler is transaction-mode).
 */
export async function migrate(
  connectionString: string,
  ssl: boolean,
  log: (m: string) => void = () => {},
): Promise<string> {
  const client = new pg.Client({ connectionString: dbUrl(connectionString, ssl) });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set(
      (await client.query<{ id: string }>("SELECT id FROM schema_migrations")).rows.map((r) => r.id),
    );
    let last = [...done].sort().pop() ?? "";
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      log(`applying migration ${m.id}`);
      await client.query("BEGIN");
      try {
        await client.query(m.sql);
        await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [m.id]);
        await client.query("COMMIT");
        last = m.id;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    }
    return last;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}
