import type { AppContext } from "../context.js";
import { q1, tx } from "../db/pool.js";
import { addEvent } from "../services/common.js";

/** jsonb export row: original columns, cleaned replacements, appended qualification columns. */
export const EXPORT_ROW_SQL = `
  l.raw || l.clean || jsonb_build_object(
    'Company Fit', coalesce(l.company_fit::text, ''),
    'Company Fit Reason', CASE WHEN l.company_fit IS NULL THEN '' ELSE coalesce(cc.reason, '') END,
    'Matched Segment', CASE WHEN l.company_fit = 'fit' THEN coalesce(cc.matched_segment, '') ELSE '' END,
    'Title Fit', coalesce(l.title_fit::text, ''),
    'Title Tier', CASE WHEN l.title_fit IS NULL THEN '' ELSE coalesce(l.title_tier::text, '') END,
    'Title Fit Reason', CASE WHEN l.title_fit IS NULL THEN '' ELSE coalesce(ct.reason, '') END,
    'Domain Check', coalesce(l.domain_check::text, ''),
    'Final Status', l.final_status::text)`;

export const EXPORT_JOINS_SQL = `
  LEFT JOIN campaign_companies cc ON cc.campaign_id = l.campaign_id AND cc.company_key = l.company_key
  LEFT JOIN campaign_titles ct ON ct.campaign_id = l.campaign_id AND ct.title_norm = coalesce(l.title_norm, '')`;

/**
 * Step 8 — in ONE transaction: exactly one final status per lead (spec order), rebuild the saved
 * final qualified list (export-row snapshot + prompt ids used), counters, status completed.
 */
export async function runFinalize(ctx: AppContext, campaignId: string): Promise<void> {
  await tx(ctx.pool, async (t) => {
    await t.query(
      `UPDATE leads SET final_status = (CASE
         WHEN preprocess_status = 'blank_email' THEN 'dropped_blank_email'
         WHEN preprocess_status = 'malformed_email' THEN 'dropped_malformed_email'
         WHEN preprocess_status = 'duplicate_email' THEN 'dropped_duplicate_email'
         WHEN company_fit IS DISTINCT FROM 'fit' THEN 'dropped_company_no_fit'
         WHEN title_fit IS DISTINCT FROM 'fit' THEN 'dropped_title_no_fit'
         WHEN personal_email_check = 'fail' THEN 'dropped_personal_email'
         WHEN domain_check IN ('match', 'variant_match', 'llm_match') THEN 'qualified'
         ELSE 'dropped_domain_mismatch' END)::final_status
       WHERE campaign_id = $1`,
      [campaignId],
    );
    await t.query("DELETE FROM final_leads WHERE campaign_id = $1", [campaignId]);
    await t.query(
      `INSERT INTO final_leads (campaign_id, lead_id, row_number, export_row, company_prompt_id, title_prompt_id)
       SELECT l.campaign_id, l.id, l.row_number, ${EXPORT_ROW_SQL}, l.company_prompt_id, l.title_prompt_id
       FROM leads l ${EXPORT_JOINS_SQL}
       WHERE l.campaign_id = $1 AND l.final_status = 'qualified'`,
      [campaignId],
    );
    const k = await q1<Record<string, number>>(
      t,
      `SELECT count(*)::int AS imported,
         count(*) FILTER (WHERE final_status = 'dropped_blank_email')::int AS blank,
         count(*) FILTER (WHERE final_status = 'dropped_malformed_email')::int AS malformed,
         count(*) FILTER (WHERE final_status = 'dropped_duplicate_email')::int AS dup,
         count(*) FILTER (WHERE preprocess_status = 'ok')::int AS after,
         count(*) FILTER (WHERE preprocess_status = 'ok' AND company_fit = 'fit')::int AS cfit,
         count(*) FILTER (WHERE final_status = 'dropped_company_no_fit')::int AS cnofit,
         count(*) FILTER (WHERE preprocess_status = 'ok' AND company_fit = 'fit' AND title_fit = 'fit')::int AS tfit,
         count(*) FILTER (WHERE final_status = 'dropped_title_no_fit')::int AS tnofit,
         count(*) FILTER (WHERE final_status = 'dropped_personal_email')::int AS personal,
         count(*) FILTER (WHERE final_status = 'dropped_domain_mismatch')::int AS mismatch,
         count(*) FILTER (WHERE final_status = 'qualified')::int AS qualified
       FROM leads WHERE campaign_id = $1`,
      [campaignId],
    );
    await t.query(
      `UPDATE campaigns SET imported = $2, blank_email = $3, malformed_email = $4, duplicate_email = $5, after_preprocess = $6,
         company_fit_leads = $7, company_no_fit_leads = $8, title_fit_leads = $9, title_no_fit_leads = $10,
         personal_email_dropped = $11, domain_mismatch_dropped = $12, final_qualified = $13,
         stage = 'done', status = 'completed', completed_at = now(), pause_requested = false, error = NULL, updated_at = now()
       WHERE id = $1`,
      [
        campaignId,
        k!.imported,
        k!.blank,
        k!.malformed,
        k!.dup,
        k!.after,
        k!.cfit,
        k!.cnofit,
        k!.tfit,
        k!.tnofit,
        k!.personal,
        k!.mismatch,
        k!.qualified,
      ],
    );
    await addEvent(t, campaignId, `Completed: ${k!.qualified} qualified leads saved to the final list`);
  });
}
