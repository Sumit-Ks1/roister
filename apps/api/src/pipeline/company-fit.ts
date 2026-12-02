import {
  buildCompanyPayload,
  CompanyResultSchema,
  companySystemPrompt,
  dataUserMessage,
  evaluateGates,
  gateConfigFromIcp,
  IcpJsonSchema,
  truncateWords,
  type CompanyPayload,
  type CompanyResult,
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
import type { BatchStage, CampaignRow } from "./types.js";

type Payload = Omit<CompanyPayload, "id">;
interface CompanyDecision {
  key: string;
  fit: "fit" | "no_fit" | "error";
  confidence: number | null;
  reason: string;
  segment: string | null;
  source: "gate" | "llm" | "cache";
}

const UPDATE_SQL = `
UPDATE campaign_companies cc SET fit = x.fit::fit_value, confidence = x.confidence, reason = x.reason,
  matched_segment = x.segment, source = x.source, prompt_id = $3
FROM jsonb_to_recordset($2::jsonb) AS x(key text, fit text, confidence real, reason text, segment text, source text)
WHERE cc.campaign_id = $1 AND cc.company_key = x.key`;

const toDecision = (
  key: string,
  r: Pick<CompanyResult, "fit" | "confidence" | "reason" | "segment">,
  source: "llm" | "cache",
): CompanyDecision => ({
  key,
  fit: r.fit,
  confidence: r.confidence,
  reason: truncateWords(r.reason ?? "", 30),
  segment: r.fit === "fit" ? (r.segment ?? null) : null,
  source,
});

/** Step 5 — company fit per UNIQUE company: deterministic gates -> global cache -> batched LLM. */
export function companyFitStage(ctx: AppContext): BatchStage {
  return {
    stage: "company_fit",

    async plan(c: CampaignRow, s) {
      const icp = IcpJsonSchema.parse(c.icp_json ?? {});
      const promptId = c.current_company_prompt_id;
      const instructions = await promptText(ctx, promptId);
      const cfg = gateConfigFromIcp(icp);
      const map = c.column_map;

      const companies: {
        key: string;
        payload: Payload;
        gate_result: string;
        gate_reason: string;
        lead_count: number;
        cacheKey: string;
      }[] = [];
      const counts = new Map(
        (
          await q<{ k: string; n: number }>(
            ctx.pool,
            `SELECT company_key AS k, count(*)::int AS n FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok' GROUP BY company_key`,
            [c.id],
          )
        ).map((r) => [r.k, r.n]),
      );
      let last = "";
      for (;;) {
        // Keyset pagination keeps memory flat; first row per company by row order supplies its data.
        const rows = await q<{ company_key: string; raw: Record<string, string> }>(
          ctx.pool,
          `SELECT DISTINCT ON (company_key) company_key, raw FROM leads
           WHERE campaign_id = $1 AND preprocess_status = 'ok' AND company_key > $2
           ORDER BY company_key, row_number LIMIT 1000`,
          [c.id, last],
        );
        if (rows.length === 0) break;
        for (const r of rows) {
          const g = evaluateGates(r.raw, map, cfg, s.gatesEnabled);
          const { id: _id, ...payload } = buildCompanyPayload(r.company_key, r.raw, map, g.payloadFacts);
          companies.push({
            key: r.company_key,
            payload,
            gate_result: g.result,
            gate_reason: g.reason,
            lead_count: counts.get(r.company_key) ?? 0,
            cacheKey: cacheKey("company_fit", instructions, payload),
          });
        }
        last = rows[rows.length - 1]!.company_key;
      }

      const cached = await cacheGetMany<CompanyResult>(
        ctx.pool,
        companies.filter((x) => x.gate_result !== "fail").map((x) => x.cacheKey),
      );
      const decided: CompanyDecision[] = [];
      const pending: string[] = [];
      for (const co of companies) {
        if (co.gate_result === "fail") {
          decided.push({
            key: co.key,
            fit: "no_fit",
            confidence: 1,
            reason: co.gate_reason,
            segment: null,
            source: "gate",
          });
          continue;
        }
        const hit = cached.get(co.cacheKey);
        if (hit) decided.push(toDecision(co.key, hit, "cache"));
        else pending.push(co.key);
      }
      const gateCount = decided.filter((d) => d.source === "gate").length;
      const cacheCount = decided.length - gateCount;

      await tx(ctx.pool, async (t) => {
        await t.query("DELETE FROM campaign_companies WHERE campaign_id = $1", [c.id]);
        await t.query("DELETE FROM job_batches WHERE campaign_id = $1 AND stage = 'company_fit'", [c.id]);
        for (const part of chunk(companies, 2000)) {
          await t.query(
            `INSERT INTO campaign_companies (campaign_id, company_key, payload, lead_count, gate_result, gate_reason)
             SELECT $1, x.key, x.payload, x.lead_count, x.gate_result, x.gate_reason
             FROM jsonb_to_recordset($2::jsonb) AS x(key text, payload jsonb, lead_count int, gate_result text, gate_reason text)`,
            [c.id, JSON.stringify(part.map(({ cacheKey: _ck, ...rest }) => rest))],
          );
        }
        for (const part of chunk(decided, 2000))
          await t.query(UPDATE_SQL, [c.id, JSON.stringify(part), promptId]);
        await insertBatches(t, c.id, "company_fit", 1, chunk(pending, s.companyBatchSize));
        await t.query(
          `UPDATE campaigns SET companies_total = $2, companies_scored = $3, company_errors = 0, updated_at = now(),
             stage_meta = stage_meta || jsonb_build_object('company_fit_planned', true, 'company_fit_prompt_id', $4::text,
               'company_fit_retry_done', false)
           WHERE id = $1`,
          [c.id, companies.length, decided.length, promptId],
        );
        await addEvent(
          t,
          c.id,
          `Company fit: ${companies.length} unique companies — ${gateCount} decided by firmographic gates, ${cacheCount} from cache, ${pending.length} to score with the LLM`,
        );
      });
      await bumpStats(ctx.pool, c.id, { gateDecisions: gateCount, cacheHits: cacheCount });
    },

    async process(c, b) {
      const promptId = String(c.stage_meta.company_fit_prompt_id ?? c.current_company_prompt_id);
      const instructions = await promptText(ctx, promptId);
      const keys = b.item_keys as string[];
      const rows = await q<{ company_key: string; payload: Payload }>(
        ctx.pool,
        "SELECT company_key, payload FROM campaign_companies WHERE campaign_id = $1 AND company_key = ANY($2::text[])",
        [c.id, keys],
      );
      const items: ScoreItem<Payload>[] = rows.map((r) => ({
        key: r.company_key,
        cacheKey: cacheKey("company_fit", instructions, r.payload),
        payload: r.payload,
      }));
      // A batch re-run after a crash/quota wait reuses what was already scored.
      const cached = await cacheGetMany<CompanyResult>(
        ctx.pool,
        items.map((i) => i.cacheKey),
      );
      const decisions: CompanyDecision[] = [];
      const todo: ScoreItem<Payload>[] = [];
      for (const it of items) {
        const hit = cached.get(it.cacheKey);
        if (hit) decisions.push(toDecision(it.key, hit, "cache"));
        else todo.push(it);
      }
      const out = await scoreWithLlm(ctx, {
        kind: "company_fit",
        system: companySystemPrompt(instructions),
        userMessage: (xs) => dataUserMessage("companies", xs),
        schema: CompanyResultSchema,
        items: todo,
        tokensPerItem: 70,
        icp: IcpJsonSchema.parse(c.icp_json ?? {}),
      });
      for (const [key, r] of out.results) decisions.push(toDecision(key, r, "llm"));
      for (const [key, why] of out.errors)
        decisions.push({
          key,
          fit: "error",
          confidence: null,
          reason: `Could not score: ${why}`,
          segment: null,
          source: "llm",
        });

      await tx(ctx.pool, async (t) => {
        await t.query(UPDATE_SQL, [c.id, JSON.stringify(decisions), promptId]);
        await markBatchDone(t, b.id);
        await t.query(
          "UPDATE campaigns SET companies_scored = companies_scored + $2, heartbeat_at = now(), updated_at = now() WHERE id = $1",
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
        "UPDATE campaign_companies SET fit = 'error', reason = 'Processing failed' WHERE campaign_id = $1 AND fit IS NULL",
        [c.id],
      );
      const errs = await q<{ company_key: string }>(
        ctx.pool,
        "SELECT company_key FROM campaign_companies WHERE campaign_id = $1 AND fit = 'error'",
        [c.id],
      );
      if (errs.length > 0 && c.stage_meta.company_fit_retry_done !== true) {
        await tx(ctx.pool, async (t) => {
          await t.query("UPDATE campaign_companies SET fit = NULL WHERE campaign_id = $1 AND fit = 'error'", [
            c.id,
          ]);
          const start = await nextBatchNo(t, c.id, "company_fit");
          await insertBatches(
            t,
            c.id,
            "company_fit",
            start,
            chunk(
              errs.map((e) => e.company_key),
              Math.max(1, Math.ceil(s.companyBatchSize / 2)),
            ),
          );
          await setStageMeta(t, c.id, { company_fit_retry_done: true });
          await addEvent(
            t,
            c.id,
            `Company fit: retrying ${errs.length} companies that could not be scored`,
            "warn",
          );
        });
        return "more";
      }
      await tx(ctx.pool, async (t) => {
        await t.query(
          `UPDATE leads l SET company_fit = cc.fit, company_prompt_id = cc.prompt_id
           FROM campaign_companies cc
           WHERE l.campaign_id = $1 AND cc.campaign_id = $1 AND cc.company_key = l.company_key AND l.preprocess_status = 'ok'`,
          [c.id],
        );
        const k = await q1<{ fit: number; nofit: number; scored: number; errors: number; total: number }>(
          t,
          `SELECT
             (SELECT count(*)::int FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok' AND company_fit = 'fit') AS fit,
             (SELECT count(*)::int FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok' AND company_fit IS DISTINCT FROM 'fit') AS nofit,
             (SELECT count(*)::int FROM campaign_companies WHERE campaign_id = $1 AND fit IN ('fit','no_fit')) AS scored,
             (SELECT count(*)::int FROM campaign_companies WHERE campaign_id = $1 AND fit = 'error') AS errors,
             (SELECT count(*)::int FROM campaign_companies WHERE campaign_id = $1) AS total`,
          [c.id],
        );
        await t.query(
          `UPDATE campaigns SET company_fit_leads = $2, company_no_fit_leads = $3, companies_scored = $4, company_errors = $5,
             companies_total = $6, stage = 'title_fit', updated_at = now() WHERE id = $1`,
          [c.id, k!.fit, k!.nofit, k!.scored, k!.errors, k!.total],
        );
        await addEvent(
          t,
          c.id,
          `Company fit done: ${k!.fit} leads fit, ${k!.nofit} no fit` +
            (k!.errors ? ` (${k!.errors} companies could not be scored and count as no fit)` : ""),
          k!.errors ? "warn" : "info",
        );
      });
      return "advance";
    },
  };
}
