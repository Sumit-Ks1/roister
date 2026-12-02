import { createHash } from "node:crypto";
import type pg from "pg";
import { CONTRACT_VERSION } from "@roister/core";
import type { Settings } from "@roister/shared";
import type { AppContext } from "../context.js";
import { q, q1 } from "../db/pool.js";

// ------------------------------------------------------------------ settings

let cached: { value: Settings; at: number } | null = null;

export function defaultSettings(ctx: Pick<AppContext, "env">): Settings {
  return {
    companyBatchSize: Math.min(50, Math.max(1, ctx.env.COMPANY_BATCH_SIZE)),
    titleBatchSize: Math.min(100, Math.max(1, ctx.env.TITLE_BATCH_SIZE)),
    postCheckBatchSize: Math.min(10_000, Math.max(100, ctx.env.POST_CHECK_BATCH_SIZE)),
    llmConcurrency: Math.min(16, Math.max(1, ctx.env.LLM_CONCURRENCY)),
    gatesEnabled: ctx.env.gatesEnabled,
    domainCheckLlm: ctx.env.domainCheckLlm,
    reviewPromptsDefault: ctx.env.reviewPromptsDefault,
  };
}

export async function getSettings(ctx: Pick<AppContext, "env" | "pool">): Promise<Settings> {
  if (cached && Date.now() - cached.at < 30_000) return cached.value;
  const row = await q1<{ value: Partial<Settings> }>(
    ctx.pool,
    "SELECT value FROM app_settings WHERE key = 'global'",
  );
  const value = { ...defaultSettings(ctx), ...(row?.value ?? {}) };
  cached = { value, at: Date.now() };
  return value;
}

export async function saveSettings(ctx: Pick<AppContext, "env" | "pool">, s: Settings): Promise<Settings> {
  await q(
    ctx.pool,
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('global', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(s)],
  );
  cached = { value: s, at: Date.now() };
  return s;
}

export function resetSettingsCache(): void {
  cached = null;
}

// ------------------------------------------------------------------ events / activity log

export async function addEvent(
  client: pg.Pool | pg.PoolClient,
  campaignId: string,
  message: string,
  level: "info" | "warn" | "error" = "info",
): Promise<void> {
  await q(client, "INSERT INTO campaign_events (campaign_id, level, message) VALUES ($1, $2, $3)", [
    campaignId,
    level,
    message.slice(0, 500),
  ]);
}

// ------------------------------------------------------------------ llm stats (flat numeric keys)

export async function bumpStats(
  client: pg.Pool | pg.PoolClient,
  campaignId: string,
  delta: Record<string, number>,
): Promise<void> {
  const d = Object.fromEntries(Object.entries(delta).filter(([, v]) => v));
  if (Object.keys(d).length === 0) return;
  await q(
    client,
    `UPDATE campaigns SET llm_stats = llm_stats || (
       SELECT coalesce(jsonb_object_agg(d.key, coalesce((llm_stats->>d.key)::numeric, 0) + d.value::numeric), '{}'::jsonb)
       FROM jsonb_each_text($2::jsonb) d)
     WHERE id = $1`,
    [campaignId, JSON.stringify(d)],
  );
}

export function statsDelta(r: {
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
}): Record<string, number> {
  const p = `${r.provider}/${r.model}`;
  return {
    calls: 1,
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    [`p:${p}:calls`]: 1,
    [`p:${p}:tokensIn`]: r.tokensIn,
    [`p:${p}:tokensOut`]: r.tokensOut,
  };
}

// ------------------------------------------------------------------ global LLM cache

/** JSON with object keys sorted, so a payload hashes the same before and after a JSONB round-trip (JSONB reorders keys). */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : x,
  );
}

/** sha256(kind + contract + prompt instructions + item payload) — model-agnostic by design. */
export function cacheKey(kind: string, instructions: string, payload: unknown): string {
  return createHash("sha256")
    .update(kind)
    .update("\u0000")
    .update(CONTRACT_VERSION)
    .update("\u0000")
    .update(instructions)
    .update("\u0000")
    .update(canonicalJson(payload))
    .digest("hex");
}

export async function cacheGetMany<T>(
  client: pg.Pool | pg.PoolClient,
  keys: string[],
): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  for (let i = 0; i < keys.length; i += 5000) {
    const rows = await q<{ key: string; result: T }>(
      client,
      "SELECT key, result FROM llm_cache WHERE key = ANY($1::text[])",
      [keys.slice(i, i + 5000)],
    );
    for (const r of rows) out.set(r.key, r.result);
  }
  return out;
}

export async function cachePutMany(
  client: pg.Pool | pg.PoolClient,
  kind: string,
  entries: { key: string; result: unknown }[],
  provider: string,
  model: string,
): Promise<void> {
  if (entries.length === 0) return;
  await q(
    client,
    `INSERT INTO llm_cache (key, kind, result, provider, model)
     SELECT x.key, $2, x.result, $3, $4 FROM jsonb_to_recordset($1::jsonb) AS x(key text, result jsonb)
     ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify(entries), kind, provider, model],
  );
}

export function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
