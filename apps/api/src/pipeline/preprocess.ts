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
    await c.query(
      `UPDATE leads SET preprocess_status = 'ok', final_status = 'pending'
       WHERE campaign_id = $1 AND preprocess_status = 'duplicate_email'`,
      [campaignId],
    );
    await c.query(
      `WITH ranked AS (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY email_norm ORDER BY row_number, id) AS rn
         FROM leads WHERE campaign_id = $1 AND preprocess_status = 'ok')
       UPDATE leads l SET preprocess_status = 'duplicate_email', final_status = 'dropped_duplicate_email'
       FROM ranked r WHERE l.id = r.id AND r.rn > 1`,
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
