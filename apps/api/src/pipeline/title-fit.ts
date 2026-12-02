import {
  dataUserMessage,
  icpTitles,
  IcpJsonSchema,
  normalizeTitle,
  titleSystemPrompt,
  TitleResultSchema,
  truncateWords,
  type TitleResult,
} from "@roister/core";
import type { AppContext } from "../context.js";
import { q, q1, tx } from "../db/pool.js";
import { addEvent, bumpStats, cacheGetMany, cacheKey, chunk } from "../services/common.js";
import {
  insertBatches,
  markBatchDone,
  nextBatchNo,
  promptText,
  scoreWithLlm,
  setStageMeta,
  type ScoreItem,
} from "./scoring.js";
import type { BatchStage } from "./types.js";

interface TitleDecision {
  key: string;
  fit: "fit" | "no_fit" | "error";
  tier: "primary" | "secondary" | "none";
  confidence: number | null;
  reason: string;
  source: "exact_match" | "rule" | "llm" | "cache";
}

const UPDATE_SQL = `
UPDATE campaign_titles ct SET fit = x.fit::fit_value, tier = x.tier::title_tier, confidence = x.confidence,
  reason = x.reason, source = x.source, prompt_id = $3
FROM jsonb_to_recordset($2::jsonb) AS x(key text, fit text, tier text, confidence real, reason text, source text)
WHERE ct.campaign_id = $1 AND ct.title_norm = x.key`;

const toDecision = (
  key: string,
  r: Pick<TitleResult, "fit" | "tier" | "confidence" | "reason">,
  source: "llm" | "cache",
): TitleDecision => ({
  key,
  fit: r.fit,
  tier: r.fit === "fit" ? (r.tier === "none" ? "secondary" : r.tier) : "none",
  confidence: r.confidence,
  reason: truncateWords(r.reason ?? "", 25),
  source,
});

/** Step 6 — title fit only for leads whose company fit, per UNIQUE normalised title. */
export function titleFitStage(ctx: AppContext): BatchStage {
  return {
    stage: "title_fit",

    async plan(c, s) {
      const icp = IcpJsonSchema.parse(c.icp_json ?? {});
      const promptId = c.current_title_prompt_id;
      const instructions = await promptText(ctx, promptId);
      const exact = new Map(icpTitles(icp).map((t) => [normalizeTitle(t.title), t]));
      const titles = await q<{ title_norm: string; sample: string; n: number }>(
        ctx.pool,
        `SELECT coalesce(title_norm, '') AS title_norm, (array_agg(coalesce(title, '') ORDER BY row_number))[1] AS sample, count(*)::int AS n
         FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok' AND company_fit = 'fit'
         GROUP BY coalesce(title_norm, '')`,
        [c.id],
      );
      const withCache = titles.map((t) => ({
        ...t,
        cacheKey: cacheKey("title_fit", instructions, t.title_norm),
      }));
      const cached = await cacheGetMany<TitleResult>(
        ctx.pool,
        withCache.map((t) => t.cacheKey),
      );
      const decided: TitleDecision[] = [];
      const pending: string[] = [];
      let exactCount = 0;
      for (const t of withCache) {
        const ex = exact.get(t.title_norm);
        if (!t.title_norm) {
          decided.push({
            key: t.title_norm,
            fit: "no_fit",
            tier: "none",
            confidence: 1,
            reason: "Missing job title",
            source: "rule",
          });
        } else if (ex) {
          exactCount++;
          decided.push({
            key: t.title_norm,
            fit: "fit",
            tier: ex.tier,
            confidence: 1,
            reason: `Exact match: ${ex.title} (${ex.tier})`,
            source: "exact_match",
          });
        } else {
          const hit = cached.get(t.cacheKey);
          if (hit) decided.push(toDecision(t.title_norm, hit, "cache"));
          else pending.push(t.title_norm);
        }
      }
      const cacheCount = decided.filter((d) => d.source === "cache").length;
      await tx(ctx.pool, async (t) => {
        await t.query("DELETE FROM campaign_titles WHERE campaign_id = $1", [c.id]);
        await t.query("DELETE FROM job_batches WHERE campaign_id = $1 AND stage = 'title_fit'", [c.id]);
        for (const part of chunk(titles, 2000)) {
          await t.query(
            `INSERT INTO campaign_titles (campaign_id, title_norm, sample_title, lead_count)
             SELECT $1, x.title_norm, x.sample, x.n FROM jsonb_to_recordset($2::jsonb) AS x(title_norm text, sample text, n int)`,
            [c.id, JSON.stringify(part)],
          );
        }
        for (const part of chunk(decided, 2000))
          await t.query(UPDATE_SQL, [c.id, JSON.stringify(part), promptId]);
        await insertBatches(t, c.id, "title_fit", 1, chunk(pending, s.titleBatchSize));
        await t.query(
          `UPDATE campaigns SET titles_total = $2, titles_scored = $3, updated_at = now(),
             stage_meta = stage_meta || jsonb_build_object('title_fit_planned', true, 'title_fit_prompt_id', $4::text, 'title_fit_retry_done', false)
           WHERE id = $1`,
          [c.id, titles.length, decided.length, promptId],
        );
        await addEvent(
          t,
          c.id,
          `Title fit: ${titles.length} unique titles among company-fit leads — ${exactCount} exact matches, ${cacheCount} from cache, ${pending.length} to score with the LLM`,
        );
      });
      await bumpStats(ctx.pool, c.id, { exactMatches: exactCount, cacheHits: cacheCount });
    },

    async process(c, b) {
      const promptId = String(c.stage_meta.title_fit_prompt_id ?? c.current_title_prompt_id);
      const instructions = await promptText(ctx, promptId);
      const rows = await q<{ title_norm: string; sample_title: string }>(
        ctx.pool,
        "SELECT title_norm, sample_title FROM campaign_titles WHERE campaign_id = $1 AND title_norm = ANY($2::text[])",
        [c.id, b.item_keys as string[]],
      );
      const items: ScoreItem<{ title: string }>[] = rows.map((r) => ({
        key: r.title_norm,
        cacheKey: cacheKey("title_fit", instructions, r.title_norm),
        payload: { title: r.sample_title },
      }));
      const cached = await cacheGetMany<TitleResult>(
        ctx.pool,
        items.map((i) => i.cacheKey),
      );
      const decisions: TitleDecision[] = [];
      const todo = items.filter((it) => {
        const hit = cached.get(it.cacheKey);
        if (hit) decisions.push(toDecision(it.key, hit, "cache"));
        return !hit;
      });
      const out = await scoreWithLlm(ctx, {
        kind: "title_fit",
        system: titleSystemPrompt(instructions),
        userMessage: (xs) => dataUserMessage("titles", xs),
        schema: TitleResultSchema,
        items: todo,
        tokensPerItem: 45,
        icp: IcpJsonSchema.parse(c.icp_json ?? {}),
      });
      for (const [key, r] of out.results) decisions.push(toDecision(key, r, "llm"));
      for (const [key, why] of out.errors)
        decisions.push({
          key,
          fit: "error",
          tier: "none",
          confidence: null,
          reason: `Could not score: ${why}`,
          source: "llm",
        });
      await tx(ctx.pool, async (t) => {
        await t.query(UPDATE_SQL, [c.id, JSON.stringify(decisions), promptId]);
        await markBatchDone(t, b.id);
        await t.query(
          "UPDATE campaigns SET titles_scored = titles_scored + $2, heartbeat_at = now(), updated_at = now() WHERE id = $1",
          [c.id, decisions.filter((d) => d.fit !== "error").length],
        );
        await bumpStats(t, c.id, {
          ...out.stats,
          cacheHits: decisions.filter((d) => d.source === "cache").length,
        });
      });
    },

    async complete(c, s) {
      // Items of permanently failed batches never got a decision: surface them as errors (never as fit).
      await q(
        ctx.pool,
        "UPDATE campaign_titles SET fit = 'error', reason = 'Processing failed' WHERE campaign_id = $1 AND fit IS NULL",
        [c.id],
      );
      const errs = await q<{ title_norm: string }>(
        ctx.pool,
        "SELECT title_norm FROM campaign_titles WHERE campaign_id = $1 AND fit = 'error'",
        [c.id],
      );
      if (errs.length > 0 && c.stage_meta.title_fit_retry_done !== true) {
        await tx(ctx.pool, async (t) => {
          await t.query("UPDATE campaign_titles SET fit = NULL WHERE campaign_id = $1 AND fit = 'error'", [
            c.id,
          ]);
          const start = await nextBatchNo(t, c.id, "title_fit");
          await insertBatches(
            t,
            c.id,
            "title_fit",
            start,
            chunk(
              errs.map((e) => e.title_norm),
              Math.max(1, Math.ceil(s.titleBatchSize / 2)),
            ),
          );
          await setStageMeta(t, c.id, { title_fit_retry_done: true });
          await addEvent(
            t,
            c.id,
            `Title fit: retrying ${errs.length} titles that could not be scored`,
            "warn",
          );
        });
        return "more";
      }
      await tx(ctx.pool, async (t) => {
        await t.query(
          `UPDATE leads l SET title_fit = ct.fit, title_tier = ct.tier, title_prompt_id = ct.prompt_id
           FROM campaign_titles ct
           WHERE l.campaign_id = $1 AND ct.campaign_id = $1 AND ct.title_norm = coalesce(l.title_norm, '')
             AND l.preprocess_status = 'ok' AND l.company_fit = 'fit'`,
          [c.id],
        );
        const k = await q1<{ fit: number; nofit: number; scored: number }>(
          t,
          `SELECT
             (SELECT count(*)::int FROM leads WHERE campaign_id = $1 AND company_fit = 'fit' AND preprocess_status = 'ok' AND title_fit = 'fit') AS fit,
             (SELECT count(*)::int FROM leads WHERE campaign_id = $1 AND company_fit = 'fit' AND preprocess_status = 'ok' AND title_fit IS DISTINCT FROM 'fit') AS nofit,
             (SELECT count(*)::int FROM campaign_titles WHERE campaign_id = $1 AND fit IN ('fit','no_fit')) AS scored`,
          [c.id],
        );
        await t.query(
          `UPDATE campaigns SET title_fit_leads = $2, title_no_fit_leads = $3, titles_scored = $4, stage = 'post_checks', updated_at = now()
           WHERE id = $1`,
          [c.id, k!.fit, k!.nofit, k!.scored],
        );
        await addEvent(t, c.id, `Title fit done: ${k!.fit} leads fit, ${k!.nofit} no fit`);
      });
      return "advance";
    },
  };
}
