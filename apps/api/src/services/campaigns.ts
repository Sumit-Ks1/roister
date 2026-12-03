import { and, desc, eq, lt, or } from "drizzle-orm";
import {
  STAGE_WEIGHTS,
  type ActivityEntry,
  type CampaignDetail,
  type CampaignListItem,
  type CampaignProgress,
  type CampaignStage,
  type Counters,
  type LlmStats,
  type RerunStage,
} from "@roister/shared";
import type { AppContext } from "../context.js";
import { campaigns } from "../db/schema.js";
import { q, q1, tx } from "../db/pool.js";
import { addEvent, HttpError } from "./common.js";

type CampaignRecord = typeof campaigns.$inferSelect;

const ORDER: Exclude<CampaignStage, "done">[] = [
  "import",
  "preprocess",
  "prompts",
  "company_fit",
  "title_fit",
  "post_checks",
  "finalize",
];

export function countersOf(c: CampaignRecord): Counters {
  return {
    totalRows: c.totalRows,
    parseErrors: c.parseErrors,
    imported: c.imported,
    blankEmail: c.blankEmail,
    malformedEmail: c.malformedEmail,
    duplicateEmail: c.duplicateEmail,
    afterPreprocess: c.afterPreprocess,
    companiesTotal: c.companiesTotal,
    companiesScored: c.companiesScored,
    companyErrors: c.companyErrors,
    companyFitLeads: c.companyFitLeads,
    companyNoFitLeads: c.companyNoFitLeads,
    titlesTotal: c.titlesTotal,
    titlesScored: c.titlesScored,
    titleFitLeads: c.titleFitLeads,
    titleNoFitLeads: c.titleNoFitLeads,
    personalEmailDropped: c.personalEmailDropped,
    domainMismatchDropped: c.domainMismatchDropped,
    finalQualified: c.finalQualified,
  };
}

export function llmStatsOf(raw: Record<string, number>): LlmStats {
  const n = (k: string) => Math.round(Number(raw[k] ?? 0));
  const byProvider: LlmStats["byProvider"] = {};
  for (const [k, v] of Object.entries(raw)) {
    const m = /^p:(.+):(calls|tokensIn|tokensOut)$/.exec(k);
    if (!m) continue;
    const p = (byProvider[m[1]!] ??= { calls: 0, tokensIn: 0, tokensOut: 0 });
    p[m[2] as "calls"] = Math.round(Number(v));
  }
  return {
    calls: n("calls"),
    tokensIn: n("tokensIn"),
    tokensOut: n("tokensOut"),
    cacheHits: n("cacheHits"),
    gateDecisions: n("gateDecisions"),
    exactMatches: n("exactMatches"),
    retries: n("retries"),
    failures: n("failures"),
    byProvider,
  };
}

/** Weighted overall % (import 10, preprocess 5, prompts 5, company 45, title 25, post 5, finalize 5). */
export function progressPercent(
  c: Pick<CampaignRecord, "status" | "stage" | "imported">,
  stageDone: number,
  stageTotal: number,
): number {
  if (c.status === "completed" || c.stage === "done") return 100;
  if (c.status === "draft" && c.stage === "import") return 0;
  const idx = ORDER.indexOf(c.stage as Exclude<CampaignStage, "done">);
  let pct = 0;
  for (let i = 0; i < idx; i++) pct += STAGE_WEIGHTS[ORDER[i]!];
  const w = STAGE_WEIGHTS[c.stage as Exclude<CampaignStage, "done">] ?? 0;
  if (c.stage === "import") pct += c.imported > 0 ? w * 0.5 : 0;
  else if (stageTotal > 0) pct += (w * stageDone) / stageTotal;
  return Math.min(99, Math.round(pct * 10) / 10);
}

async function stageBatchStats(
  ctx: AppContext,
  id: string,
  stage: string,
): Promise<{ done: number; total: number; recent: number }> {
  if (!["company_fit", "title_fit", "post_checks"].includes(stage)) return { done: 0, total: 0, recent: 0 };
  const r = await q1<{ done: number; total: number; recent: number }>(
    ctx.pool,
    `SELECT count(*) FILTER (WHERE status IN ('done','failed'))::int AS done, count(*)::int AS total,
            count(*) FILTER (WHERE status = 'done' AND done_at > now() - interval '2 minutes')::int AS recent
     FROM job_batches WHERE campaign_id = $1 AND stage = $2::campaign_stage`,
    [id, stage],
  );
  return r ?? { done: 0, total: 0, recent: 0 };
}

export async function loadCampaign(ctx: AppContext, id: string): Promise<CampaignRecord> {
  const [c] = await ctx.db.select().from(campaigns).where(eq(campaigns.id, id)).limit(1);
  if (!c) throw new HttpError(404, "not_found", "Campaign not found");
  return c;
}

export async function getProgress(
  ctx: AppContext,
  id: string,
  c?: CampaignRecord,
): Promise<CampaignProgress> {
  const camp = c ?? (await loadCampaign(ctx, id));
  // Self-healing: a campaign someone is watching always has a worker driving it, even if the instance that
  // queued it was replaced before it could hand over (waking a busy worker is a no-op).
  if (camp.status === "queued" || camp.status === "running") ctx.wake();
  const bs = await stageBatchStats(ctx, id, camp.stage);
  const events = await q<{ at: Date; level: ActivityEntry["level"]; message: string }>(
    ctx.pool,
    "SELECT at, level, message FROM campaign_events WHERE campaign_id = $1 ORDER BY id DESC LIMIT 25",
    [id],
  );
  // ETA from rolling throughput of the last 2 minutes (current stage).
  const remaining = bs.total - bs.done;
  const eta =
    bs.recent > 0 && remaining > 0
      ? Math.round(remaining / (bs.recent / 120))
      : remaining === 0 && bs.total > 0
        ? 0
        : null;
  const icpStatus = (
    ["none", "processing", "ready", "failed"].includes(camp.icpStatus) ? camp.icpStatus : "none"
  ) as CampaignProgress["icpStatus"];
  return {
    id: camp.id,
    name: camp.name,
    status: camp.status,
    stage: camp.stage,
    pauseRequested: camp.pauseRequested,
    progress: progressPercent(camp, bs.done, bs.total),
    etaSeconds: camp.status === "running" ? eta : null,
    stageDone: bs.done,
    stageTotal: bs.total,
    counters: countersOf(camp),
    error: camp.error ?? (camp.icpStatus === "failed" ? camp.icpError : null),
    icpStatus,
    activity: events.map((e) => ({ at: new Date(e.at).toISOString(), level: e.level, message: e.message })),
    quotaRetryAt: camp.quotaRetryAt ? camp.quotaRetryAt.toISOString() : null,
    updatedAt: camp.updatedAt.toISOString(),
  };
}

export async function getDetail(ctx: AppContext, id: string): Promise<CampaignDetail> {
  const c = await loadCampaign(ctx, id);
  const p = await getProgress(ctx, id, c);
  return {
    ...p,
    reviewPromptsBeforeScoring: c.reviewPromptsBeforeScoring,
    csvFilename: c.csvFilename,
    icpFilename: c.icpFilename,
    csvHeaders: c.csvHeaders,
    llmStats: llmStatsOf(c.llmStats),
    currentCompanyPromptId: c.currentCompanyPromptId,
    currentTitlePromptId: c.currentTitlePromptId,
    createdAt: c.createdAt.toISOString(),
    startedAt: c.startedAt?.toISOString() ?? null,
    completedAt: c.completedAt?.toISOString() ?? null,
  };
}

export async function listCampaigns(
  ctx: AppContext,
  cursor?: string,
  limit = 50,
): Promise<{ items: CampaignListItem[]; nextCursor: string | null }> {
  let where;
  if (cursor) {
    const [ts, cid] = Buffer.from(cursor, "base64url").toString().split("|");
    if (ts && cid) {
      const d = new Date(ts);
      where = or(lt(campaigns.createdAt, d), and(eq(campaigns.createdAt, d), lt(campaigns.id, cid)));
    }
  }
  const rows = await ctx.db
    .select({
      id: campaigns.id,
      name: campaigns.name,
      status: campaigns.status,
      stage: campaigns.stage,
      imported: campaigns.imported,
      finalQualified: campaigns.finalQualified,
      createdAt: campaigns.createdAt,
    })
    .from(campaigns)
    .where(where)
    .orderBy(desc(campaigns.createdAt), desc(campaigns.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  // Light progress for running campaigns (batch counts only for the current stage).
  const items: CampaignListItem[] = [];
  for (const r of page) {
    let progress = r.status === "completed" ? 100 : 0;
    if (["running", "queued", "paused", "waiting_for_quota", "awaiting_prompt_review"].includes(r.status)) {
      const bs = await stageBatchStats(ctx, r.id, r.stage);
      progress = progressPercent(r, bs.done, bs.total);
    }
    items.push({
      id: r.id,
      name: r.name,
      status: r.status,
      stage: r.stage,
      totalLeads: r.imported,
      finalQualified: r.finalQualified,
      progress,
      createdAt: r.createdAt.toISOString(),
    });
  }
  const lastRow = page[page.length - 1];
  const nextCursor =
    rows.length > limit && lastRow
      ? Buffer.from(`${lastRow.createdAt.toISOString()}|${lastRow.id}`).toString("base64url")
      : null;
  return { items, nextCursor };
}

// ------------------------------------------------------------------ actions

export async function startCampaign(ctx: AppContext, id: string): Promise<void> {
  const c = await loadCampaign(ctx, id);
  if (c.status !== "draft")
    throw new HttpError(409, "invalid_state", `Cannot start a campaign that is ${c.status}`);
  if (!c.csvFilename || c.stage === "import")
    throw new HttpError(400, "missing_csv", "Upload the leads CSV first");
  if (!c.icpFilename) throw new HttpError(400, "missing_icp", "Upload the ICP PDF first");
  await q(
    ctx.pool,
    "UPDATE campaigns SET status = 'queued', error = NULL, pause_requested = false, updated_at = now() WHERE id = $1",
    [id],
  );
  await addEvent(ctx.pool, id, "Processing queued");
  ctx.wake();
}

export async function pauseCampaign(ctx: AppContext, id: string): Promise<void> {
  const c = await loadCampaign(ctx, id);
  if (c.status === "running") {
    await q(ctx.pool, "UPDATE campaigns SET pause_requested = true, updated_at = now() WHERE id = $1", [id]);
    await addEvent(ctx.pool, id, "Pause requested — finishing in-flight batches");
  } else if (["queued", "waiting_for_quota", "awaiting_prompt_review"].includes(c.status)) {
    await q(
      ctx.pool,
      "UPDATE campaigns SET status = 'paused', pause_requested = false, quota_retry_at = NULL, updated_at = now() WHERE id = $1",
      [id],
    );
    await addEvent(ctx.pool, id, "Paused");
  } else if (c.status !== "paused") {
    throw new HttpError(409, "invalid_state", `Cannot pause a campaign that is ${c.status}`);
  }
}

export async function resumeCampaign(ctx: AppContext, id: string): Promise<void> {
  const c = await loadCampaign(ctx, id);
  if (c.status === "running" && c.pauseRequested) {
    await q(ctx.pool, "UPDATE campaigns SET pause_requested = false, updated_at = now() WHERE id = $1", [id]);
  } else if (c.status === "paused" || (c.status === "failed" && c.stage !== "import")) {
    await q(
      ctx.pool,
      "UPDATE campaigns SET status = 'running', pause_requested = false, error = NULL, updated_at = now() WHERE id = $1",
      [id],
    );
    // A failed campaign resumes from its last completed batch: requeue failed batches of the current stage.
    await q(
      ctx.pool,
      "UPDATE job_batches SET status = 'pending', attempts = 0 WHERE campaign_id = $1 AND status = 'failed'",
      [id],
    );
  } else {
    throw new HttpError(409, "invalid_state", `Cannot resume a campaign that is ${c.status}`);
  }
  await addEvent(ctx.pool, id, "Resumed");
  ctx.wake();
}

export async function cancelCampaign(ctx: AppContext, id: string): Promise<void> {
  const c = await loadCampaign(ctx, id);
  if (["completed", "cancelled"].includes(c.status))
    throw new HttpError(409, "invalid_state", `Campaign is already ${c.status}`);
  await tx(ctx.pool, async (t) => {
    await t.query(
      "UPDATE campaigns SET status = 'cancelled', pause_requested = false, quota_retry_at = NULL, updated_at = now() WHERE id = $1",
      [id],
    );
    await t.query("DELETE FROM job_batches WHERE campaign_id = $1 AND status = 'pending'", [id]);
    await addEvent(t, id, "Cancelled", "warn");
  });
}

export async function approvePrompts(ctx: AppContext, id: string): Promise<void> {
  const c = await loadCampaign(ctx, id);
  await q(
    ctx.pool,
    `UPDATE campaigns SET prompts_approved = true,
       status = CASE WHEN status = 'awaiting_prompt_review' THEN 'running'::campaign_status ELSE status END, updated_at = now()
     WHERE id = $1`,
    [id],
  );
  await addEvent(ctx.pool, id, "Prompts approved");
  if (c.status === "awaiting_prompt_review") ctx.wake();
}

/** Re-run from a stage: reset downstream fields/counters, rebuild batches, reuse the global LLM cache. */
export async function rerunFrom(ctx: AppContext, id: string, from: RerunStage): Promise<void> {
  const c = await loadCampaign(ctx, id);
  if (["running", "queued", "uploading", "waiting_for_quota"].includes(c.status))
    throw new HttpError(409, "invalid_state", "Pause or wait for the campaign to finish before re-running");
  if (c.stage === "import" || c.imported === 0)
    throw new HttpError(409, "invalid_state", "Nothing to re-run yet");
  const order: RerunStage[] = ["company_fit", "title_fit", "post_checks"];
  const fromIdx = order.indexOf(from);
  const curIdx = ORDER.indexOf(c.stage as Exclude<CampaignStage, "done">);
  if (c.stage !== "done" && curIdx < ORDER.indexOf(from))
    throw new HttpError(409, "invalid_state", `The campaign has not reached ${from.replace("_", " ")} yet`);
  await tx(ctx.pool, async (t) => {
    const stages = order.slice(fromIdx);
    await t.query("DELETE FROM job_batches WHERE campaign_id = $1 AND stage = ANY($2::campaign_stage[])", [
      id,
      stages,
    ]);
    await t.query("DELETE FROM final_leads WHERE campaign_id = $1", [id]);
    if (fromIdx <= 0) {
      await t.query("DELETE FROM campaign_companies WHERE campaign_id = $1", [id]);
      await t.query("UPDATE leads SET company_fit = NULL, company_prompt_id = NULL WHERE campaign_id = $1", [
        id,
      ]);
    }
    if (fromIdx <= 1) {
      await t.query("DELETE FROM campaign_titles WHERE campaign_id = $1", [id]);
      await t.query(
        "UPDATE leads SET title_fit = NULL, title_tier = NULL, title_prompt_id = NULL WHERE campaign_id = $1",
        [id],
      );
    }
    await t.query(
      `UPDATE leads SET personal_email_check = NULL, domain_check = NULL, domain_check_reason = NULL,
         final_status = CASE WHEN preprocess_status = 'ok' THEN 'pending'::final_status ELSE final_status END
       WHERE campaign_id = $1`,
      [id],
    );
    const meta: Record<string, unknown> = {};
    for (const s of stages) meta[`${s}_planned`] = false;
    await t.query(
      `UPDATE campaigns SET stage = $2::campaign_stage, status = 'queued', pause_requested = false, error = NULL, completed_at = NULL,
         stage_meta = stage_meta || $3::jsonb,
         companies_total = CASE WHEN $4 THEN 0 ELSE companies_total END,
         companies_scored = CASE WHEN $4 THEN 0 ELSE companies_scored END,
         company_errors = CASE WHEN $4 THEN 0 ELSE company_errors END,
         company_fit_leads = CASE WHEN $4 THEN 0 ELSE company_fit_leads END,
         company_no_fit_leads = CASE WHEN $4 THEN 0 ELSE company_no_fit_leads END,
         titles_total = CASE WHEN $5 THEN 0 ELSE titles_total END,
         titles_scored = CASE WHEN $5 THEN 0 ELSE titles_scored END,
         title_fit_leads = CASE WHEN $5 THEN 0 ELSE title_fit_leads END,
         title_no_fit_leads = CASE WHEN $5 THEN 0 ELSE title_no_fit_leads END,
         personal_email_dropped = 0, domain_mismatch_dropped = 0, final_qualified = 0, updated_at = now()
       WHERE id = $1`,
      [id, from, JSON.stringify(meta), fromIdx <= 0, fromIdx <= 1],
    );
    await addEvent(t, id, `Re-run requested from ${from.replace("_", " ")} (cached decisions are reused)`);
  });
  ctx.wake();
}

export async function deleteCampaign(ctx: AppContext, id: string): Promise<void> {
  const r = await ctx.db.delete(campaigns).where(eq(campaigns.id, id)).returning({ id: campaigns.id });
  if (r.length === 0) throw new HttpError(404, "not_found", "Campaign not found");
}
