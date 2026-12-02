import {
  checkPersonalEmail,
  dataUserMessage,
  DOMAIN_ADJUDICATION_SYSTEM,
  DomainResultSchema,
  matchEmailDomain,
  parseHost,
  truncateWords,
  type DomainResult,
} from "@roister/core";
import type { AppContext } from "../context.js";
import { q, q1, tx } from "../db/pool.js";
import { addEvent, bumpStats, cacheGetMany, cacheKey } from "../services/common.js";
import { insertBatches, markBatchDone, scoreWithLlm } from "./scoring.js";
import type { BatchStage } from "./types.js";

interface PairPayload {
  email_domain: string;
  company_name: string;
  company_website: string;
  company_name_for_emails?: string;
}

/**
 * Step 7 — deterministic post-fit checks in batches of lead-id ranges, computed for every preprocessed
 * lead (so the drawer can show them); drop counters only count leads that passed title fit (spec order).
 * Tier-4 ambiguous domains are adjudicated by the LLM only for leads that actually reach this step.
 */
export function postChecksStage(ctx: AppContext): BatchStage {
  return {
    stage: "post_checks",

    async plan(c, s) {
      const ranges = await q<{ lo: number; hi: number }>(
        ctx.pool,
        `SELECT min(id) AS lo, max(id) AS hi FROM (
           SELECT id, (row_number() OVER (ORDER BY id) - 1) / $2 AS g FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok'
         ) s GROUP BY g ORDER BY g`,
        [c.id, s.postCheckBatchSize],
      );
      await tx(ctx.pool, async (t) => {
        await t.query("DELETE FROM job_batches WHERE campaign_id = $1 AND stage = 'post_checks'", [c.id]);
        await insertBatches(
          t,
          c.id,
          "post_checks",
          1,
          ranges.map((r) => [r.lo, r.hi]),
        );
        await t.query(
          `UPDATE campaigns SET stage_meta = stage_meta || '{"post_checks_planned": true}'::jsonb, updated_at = now() WHERE id = $1`,
          [c.id],
        );
      });
    },

    async process(c, b, s) {
      const [lo, hi] = b.item_keys as [number, number];
      const nameForEmailsHeader = c.column_map.companyNameForEmails ?? "";
      const leads = await q<{
        id: number;
        email_domain: string | null;
        website: string | null;
        company_name: string | null;
        company_domain: string | null;
        cnfe: string | null;
        title_fit: string | null;
      }>(
        ctx.pool,
        `SELECT id, email_domain, website, company_name, company_domain, raw->>$4 AS cnfe, title_fit::text AS title_fit
         FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok' AND id BETWEEN $2 AND $3`,
        [c.id, lo, hi, nameForEmailsHeader],
      );

      type Upd = { id: number; personal: string; domain: string; reason: string };
      const updates: Upd[] = [];
      const ambiguous = new Map<string, { payload: PairPayload; ids: number[] }>();
      for (const l of leads) {
        const personal = checkPersonalEmail(
          l.email_domain,
          l.company_domain ?? parseHost(l.website)?.domain ?? null,
        );
        const m = matchEmailDomain({
          emailDomain: l.email_domain,
          website: l.website,
          companyName: l.company_name,
          companyNameForEmails: l.cnfe,
        });
        const u: Upd = { id: l.id, personal, domain: m.tier, reason: m.reason };
        if (personal === "exception_keep") u.reason = `company domain is the mailbox provider; ${m.reason}`;
        updates.push(u);
        const counted = l.title_fit === "fit" && personal !== "fail";
        if (m.tier === "ambiguous" && counted) {
          if (!s.domainCheckLlm) {
            u.domain = "mismatch";
            u.reason = `ambiguous (${m.reason}); LLM domain check disabled`;
          } else {
            const payload: PairPayload = {
              email_domain: l.email_domain ?? "",
              company_name: l.company_name ?? "",
              company_website: l.website ?? "",
              ...(l.cnfe ? { company_name_for_emails: l.cnfe } : {}),
            };
            const key = JSON.stringify(payload);
            const e = ambiguous.get(key) ?? { payload, ids: [] };
            e.ids.push(l.id);
            ambiguous.set(key, e);
          }
        } else if (m.tier === "ambiguous") {
          u.reason = `ambiguous (${m.reason}); not adjudicated because the lead did not reach post-fit checks`;
        }
      }

      let stats: Record<string, number> = {};
      if (ambiguous.size > 0) {
        const entries = [...ambiguous.entries()].map(([k, v]) => ({
          key: k,
          cacheKey: cacheKey("domain_check", DOMAIN_ADJUDICATION_SYSTEM, v.payload),
          payload: v.payload,
          ids: v.ids,
        }));
        const cached = await cacheGetMany<DomainResult>(
          ctx.pool,
          entries.map((e) => e.cacheKey),
        );
        const decisions = new Map<string, { match: boolean; reason: string }>();
        for (const e of entries) {
          const hit = cached.get(e.cacheKey);
          if (hit) decisions.set(e.key, { match: hit.match, reason: hit.reason });
        }
        const todo = entries.filter((e) => !decisions.has(e.key));
        for (let i = 0; i < todo.length; i += 25) {
          const out = await scoreWithLlm(ctx, {
            kind: "domain_check",
            system: DOMAIN_ADJUDICATION_SYSTEM,
            userMessage: (xs) => dataUserMessage("pairs", xs),
            schema: DomainResultSchema,
            items: todo.slice(i, i + 25),
            tokensPerItem: 40,
            icp: null,
          });
          for (const [k, r] of out.results) decisions.set(k, { match: r.match, reason: r.reason });
          for (const [k, why] of out.errors)
            decisions.set(k, { match: false, reason: `LLM check failed: ${why}` });
          stats = Object.fromEntries(
            [...new Set([...Object.keys(stats), ...Object.keys(out.stats)])].map((k) => [
              k,
              (stats[k] ?? 0) + (out.stats[k] ?? 0),
            ]),
          );
        }
        const byId = new Map(updates.map((u) => [u.id, u]));
        for (const e of entries) {
          const d = decisions.get(e.key);
          for (const id of e.ids) {
            const u = byId.get(id);
            if (!u || !d) continue;
            u.domain = d.match ? "llm_match" : "mismatch";
            u.reason = `LLM: ${truncateWords(d.reason, 25)} (${u.reason})`;
          }
        }
        stats.cacheHits = (stats.cacheHits ?? 0) + (entries.length - todo.length);
      }

      await tx(ctx.pool, async (t) => {
        for (let i = 0; i < updates.length; i += 2000) {
          await t.query(
            `UPDATE leads l SET personal_email_check = x.personal::personal_check, domain_check = x.domain::domain_check,
               domain_check_reason = x.reason
             FROM jsonb_to_recordset($2::jsonb) AS x(id bigint, personal text, domain text, reason text)
             WHERE l.campaign_id = $1 AND l.id = x.id`,
            [c.id, JSON.stringify(updates.slice(i, i + 2000))],
          );
        }
        await markBatchDone(t, b.id);
        await t.query("UPDATE campaigns SET heartbeat_at = now(), updated_at = now() WHERE id = $1", [c.id]);
        await bumpStats(t, c.id, stats);
      });
    },

    async complete(c) {
      const k = await q1<{ personal: number; mismatch: number }>(
        ctx.pool,
        `SELECT count(*) FILTER (WHERE personal_email_check = 'fail')::int AS personal,
                count(*) FILTER (WHERE personal_email_check IS DISTINCT FROM 'fail'
                                   AND domain_check IS DISTINCT FROM 'match' AND domain_check IS DISTINCT FROM 'variant_match'
                                   AND domain_check IS DISTINCT FROM 'llm_match')::int AS mismatch
         FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok' AND company_fit = 'fit' AND title_fit = 'fit'`,
        [c.id],
      );
      await q(
        ctx.pool,
        `UPDATE campaigns SET personal_email_dropped = $2, domain_mismatch_dropped = $3, stage = 'finalize', updated_at = now() WHERE id = $1`,
        [c.id, k!.personal, k!.mismatch],
      );
      await addEvent(
        ctx.pool,
        c.id,
        `Post-fit checks: ${k!.personal} personal emails and ${k!.mismatch} domain mismatches dropped`,
      );
      return "advance";
    },
  };
}
