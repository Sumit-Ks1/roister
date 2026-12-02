import type pg from "pg";
import { parseResults, type ChatMessage, type IcpJson, type LlmTaskKind } from "@roister/core";
import type { z } from "zod";
import type { AppContext } from "../context.js";
import { q, q1 } from "../db/pool.js";
import { LlmCallError, QuotaExhaustedError } from "../llm/router.js";
import { cachePutMany, statsDelta } from "../services/common.js";

export interface ScoreItem<P> {
  /** Stable key (company_key, title_norm, pair key). */
  key: string;
  /** Global cache key for this item's decision. */
  cacheKey: string;
  /** What the model sees (without id; a short per-call id is added). */
  payload: P;
}

export interface ScoreOutcome<R> {
  results: Map<string, R>;
  errors: Map<string, string>;
  stats: Record<string, number>;
}

/**
 * Score items with the LLM. Ids missing/invalid in a response are retried in smaller batches (split in
 * half, down to 1); an item that failed 3 times is reported as an error. Successful results are written
 * to the global cache immediately, so a batch interrupted by a quota wait or crash never pays twice.
 * QuotaExhaustedError propagates (the caller releases the batch and waits).
 */
export async function scoreWithLlm<P extends object, R extends { id: string }>(
  ctx: AppContext,
  args: {
    kind: LlmTaskKind;
    system: string;
    userMessage: (items: (P & { id: string })[]) => string;
    schema: z.ZodType<R>;
    items: ScoreItem<P>[];
    tokensPerItem: number;
    icp: IcpJson | null;
  },
): Promise<ScoreOutcome<R>> {
  const results = new Map<string, R>();
  const errors = new Map<string, string>();
  const failures = new Map<string, number>();
  const stats: Record<string, number> = {};
  const add = (d: Record<string, number>) => {
    for (const [k, v] of Object.entries(d)) stats[k] = (stats[k] ?? 0) + v;
  };

  const run = async (group: ScoreItem<P>[]): Promise<void> => {
    if (group.length === 0) return;
    const withIds = group.map((it, i) => ({ ...it.payload, id: String(i + 1) }));
    const byId = new Map(group.map((it, i) => [String(i + 1), it]));
    const messages: ChatMessage[] = [
      { role: "system", content: args.system },
      { role: "user", content: args.userMessage(withIds) },
    ];
    let missing: ScoreItem<P>[];
    let why = "missing or invalid in model output";
    try {
      const res = await ctx.llm.call({
        kind: args.kind,
        messages,
        items: withIds,
        icp: args.icp,
        maxTokens: Math.min(8000, 200 + group.length * args.tokensPerItem),
        json: true,
      });
      add(statsDelta(res));
      const parsed = parseResults(res.text, [...byId.keys()], args.schema);
      const fresh: { key: string; result: unknown }[] = [];
      for (const [id, r] of parsed.valid) {
        const it = byId.get(id)!;
        results.set(it.key, r);
        fresh.push({ key: it.cacheKey, result: { ...r, id: undefined } });
      }
      await cachePutMany(ctx.pool, args.kind, fresh, res.provider, res.model);
      missing = parsed.missing.map((id) => byId.get(id)!);
    } catch (e) {
      if (e instanceof QuotaExhaustedError) throw e;
      why = e instanceof LlmCallError ? e.message : `unexpected: ${(e as Error).message}`;
      missing = group;
    }
    if (missing.length === 0) return;
    add({ retries: missing.length });
    const retry: ScoreItem<P>[] = [];
    for (const it of missing) {
      const n = (failures.get(it.key) ?? 0) + 1;
      failures.set(it.key, n);
      if (n >= 3) errors.set(it.key, why.slice(0, 200));
      else retry.push(it);
    }
    if (retry.length === 0) return;
    if (retry.length === 1) return run(retry);
    const mid = Math.ceil(retry.length / 2);
    await run(retry.slice(0, mid));
    await run(retry.slice(mid));
  };

  await run(args.items);
  if (errors.size) add({ failures: errors.size });
  return { results, errors, stats };
}

/** Mark a batch done (inside the result transaction). */
export async function markBatchDone(c: pg.PoolClient, batchId: number): Promise<void> {
  await c.query(
    "UPDATE job_batches SET status = 'done', done_at = now(), locked_by = NULL, error = NULL WHERE id = $1",
    [batchId],
  );
}

const promptCache = new Map<string, string>();
export async function promptText(ctx: AppContext, promptId: string | null | undefined): Promise<string> {
  if (!promptId) throw new Error("No prompt available for this stage");
  const hit = promptCache.get(promptId);
  if (hit) return hit;
  const row = await q1<{ instructions: string }>(
    ctx.pool,
    "SELECT instructions FROM campaign_prompts WHERE id = $1",
    [promptId],
  );
  if (!row) throw new Error(`Prompt ${promptId} not found`);
  promptCache.set(promptId, row.instructions);
  return row.instructions;
}

export async function nextBatchNo(
  c: pg.PoolClient | pg.Pool,
  campaignId: string,
  stage: string,
): Promise<number> {
  const r = await q<{ n: number }>(
    c,
    "SELECT coalesce(max(batch_no), 0)::int AS n FROM job_batches WHERE campaign_id = $1 AND stage = $2",
    [campaignId, stage],
  );
  return (r[0]?.n ?? 0) + 1;
}

export async function insertBatches(
  c: pg.PoolClient,
  campaignId: string,
  stage: string,
  startNo: number,
  groups: unknown[][],
): Promise<void> {
  for (let i = 0; i < groups.length; i += 500) {
    const rows = groups.slice(i, i + 500).map((g, j) => ({ batch_no: startNo + i + j, item_keys: g }));
    await c.query(
      `INSERT INTO job_batches (campaign_id, stage, batch_no, item_keys)
       SELECT $1, $2::campaign_stage, x.batch_no, x.item_keys FROM jsonb_to_recordset($3::jsonb) AS x(batch_no int, item_keys jsonb)
       ON CONFLICT (campaign_id, stage, batch_no) DO NOTHING`,
      [campaignId, stage, JSON.stringify(rows)],
    );
  }
}

export async function setStageMeta(
  c: pg.PoolClient | pg.Pool,
  campaignId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await c.query(
    "UPDATE campaigns SET stage_meta = stage_meta || $2::jsonb, updated_at = now() WHERE id = $1",
    [campaignId, JSON.stringify(patch)],
  );
}
