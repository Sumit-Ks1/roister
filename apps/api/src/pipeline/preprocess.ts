import type { AppContext } from "../context.js";
import { q1, tx } from "../db/pool.js";
import { addEvent } from "../services/common.js";

/**
 * Step 3 — set-based preprocessing. Blank and malformed were classified per row during import; here
 * duplicates are marked among the remaining valid emails, keeping the first occurrence by row number.
 * Each lead gets exactly one drop reason. Idempotent.
 */
export async function runPreprocess(ctx: AppContext, campaignId: string): Promise<void> {
  await tx(ctx.pool, async (c) => {
    // A nested loop is never right for the email self-join; guard against stale statistics.
    await c.query("SET LOCAL enable_nestloop = off");
    await c.query(
      `UPDATE leads SET preprocess_status = 'ok', final_status = 'pending'
       WHERE campaign_id = $1 AND preprocess_status = 'duplicate_email'`,
      [campaignId],
    );
    // Same result as ROW_NUMBER() OVER (PARTITION BY email_norm ORDER BY row_number) > 1, but hash-aggregated
    // instead of sorting every email (row_number is unique per campaign, so the first occurrence is min(row_number)).
    await c.query(
      `WITH firsts AS (
         SELECT email_norm, min(row_number) AS first_row
         FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok'
         GROUP BY email_norm HAVING count(*) > 1)
       UPDATE leads l SET preprocess_status = 'duplicate_email', final_status = 'dropped_duplicate_email'
       FROM firsts f
       WHERE l.campaign_id = $1 AND l.preprocess_status = 'ok' AND l.email_norm = f.email_norm AND l.row_number > f.first_row`,
      [campaignId],
    );
    const counts = await q1<{ imported: number; blank: number; malformed: number; dup: number; ok: number }>(
      c,
      `SELECT count(*)::int AS imported,
              count(*) FILTER (WHERE preprocess_status = 'blank_email')::int AS blank,
              count(*) FILTER (WHERE preprocess_status = 'malformed_email')::int AS malformed,
              count(*) FILTER (WHERE preprocess_status = 'duplicate_email')::int AS dup,
              count(*) FILTER (WHERE preprocess_status = 'ok')::int AS ok
       FROM leads WHERE campaign_id = $1`,
      [campaignId],
    );
    const k = counts ?? { imported: 0, blank: 0, malformed: 0, dup: 0, ok: 0 };
    await c.query(
      `UPDATE campaigns SET imported = $2, blank_email = $3, malformed_email = $4, duplicate_email = $5,
         after_preprocess = $6, stage = 'prompts', updated_at = now(), heartbeat_at = now() WHERE id = $1`,
      [campaignId, k.imported, k.blank, k.malformed, k.dup, k.ok],
    );
    await addEvent(
      c,
      campaignId,
      `Preprocessing: ${k.blank} blank, ${k.malformed} malformed, ${k.dup} duplicate emails dropped; ${k.ok} leads remain`,
    );
  });
}
