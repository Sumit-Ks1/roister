import type { Settings } from "@roister/shared";
import type { AppContext } from "../context.js";
import { q, q1 } from "../db/pool.js";
import { QuotaExhaustedError } from "../llm/router.js";
import { companyFitStage } from "../pipeline/company-fit.js";
import { runFinalize } from "../pipeline/finalize.js";
import { processIcp } from "../pipeline/icp.js";
import { postChecksStage } from "../pipeline/post-checks.js";
import { runPreprocess } from "../pipeline/preprocess.js";
import { titleFitStage } from "../pipeline/title-fit.js";
import {
  CAMPAIGN_ROW_SQL,
  type BatchRow,
  type BatchStage,
  type BatchStageName,
  type CampaignRow,
} from "../pipeline/types.js";
import { addEvent, getSettings } from "../services/common.js";

const BATCH_STAGES = new Set<string>(["company_fit", "title_fit", "post_checks"]);
const MAX_BATCH_ATTEMPTS = 5;
/**
 * Extra checks for work after boot. During a zero-downtime deploy the old instance keeps serving for a few
 * seconds after this one boots: a campaign it starts (or the batches it holds when it is stopped) would
 * otherwise wait, because an idle worker does not poll the database. Render stops the old instance within
 * ~30 s of the switch, so these checks cover that window and cost one query each.
 */
const POST_BOOT_RECHECK_SECONDS = [30, 90, 180];

/**
 * In-process job engine. All state lives in Postgres (campaigns + job_batches), so a restart resumes
 * from the last completed batch. When nothing is queued/running the loop sleeps WITHOUT touching the DB
 * (Neon scale-to-zero friendly); it is woken in-process by API actions, quota timers and boot recovery.
 */
export class Worker {
  private stopped = false;
  private wakeFlag = false;
  private wakeResolve: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly quotaTimers = new Map<string, NodeJS.Timeout>();
  private readonly inflight = new Set<number>();
  private readonly errors = new Map<string, number>();
  private readonly stages: Record<BatchStageName, BatchStage>;
  /** Test hook: abandon work like a crashed process (no batch release, no status updates). */
  private crashed = false;

  constructor(
    private readonly ctx: AppContext,
    private readonly recheckSeconds: readonly number[] = POST_BOOT_RECHECK_SECONDS,
  ) {
    this.stages = {
      company_fit: companyFitStage(ctx),
      title_fit: titleFitStage(ctx),
      post_checks: postChecksStage(ctx),
    };
  }

  wake = (): void => {
    this.wakeFlag = true;
    this.wakeResolve?.();
  };

  async start(): Promise<void> {
    await this.recover();
    this.heartbeat = setInterval(() => void this.beat(), 20_000);
    this.heartbeat.unref();
    for (const s of this.recheckSeconds) setTimeout(this.wake, s * 1000).unref();
    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake();
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const t of this.quotaTimers.values()) clearTimeout(t);
    await this.loopPromise;
  }

  /** Simulate a hard crash (tests): stop immediately, abandon in-flight work, leave running batches as they are. */
  crash(): void {
    this.crashed = true;
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const t of this.quotaTimers.values()) clearTimeout(t);
    this.wakeResolve?.();
  }

  get idle(): boolean {
    return this.wakeResolve !== null && this.inflight.size === 0;
  }

  private async sleep(ms?: number): Promise<void> {
    if (this.wakeFlag || this.stopped) {
      this.wakeFlag = false;
      return;
    }
    await new Promise<void>((resolve) => {
      this.wakeResolve = resolve;
      if (ms) setTimeout(resolve, ms).unref();
    });
    this.wakeResolve = null;
    this.wakeFlag = false;
  }

  private async beat(): Promise<void> {
    if (this.inflight.size === 0 || this.crashed) return;
    await q(this.ctx.pool, "UPDATE job_batches SET heartbeat_at = now() WHERE id = ANY($1::bigint[])", [
      [...this.inflight],
    ]).catch(() => undefined);
  }

  /** Boot recovery: requeue interrupted batches and resume campaigns ("from the last completed batch"). */
  async recover(): Promise<void> {
    const { pool, env, log } = this.ctx;
    const singleInstance = env.WORKER_MODE === "all";
    const requeued = await q<{ campaign_id: string }>(
      pool,
      `UPDATE job_batches SET status = 'pending', locked_by = NULL
       WHERE status = 'running' AND ($1 OR heartbeat_at IS NULL OR heartbeat_at < now() - make_interval(secs => $2))
       RETURNING campaign_id`,
      [singleInstance, env.STALE_BATCH_SECONDS],
    );
    const resumed = await q<{ id: string }>(
      pool,
      `UPDATE campaigns SET status = 'running', quota_retry_at = NULL, updated_at = now()
       WHERE status = 'waiting_for_quota' RETURNING id`,
    );
    await q(
      pool,
      `UPDATE campaigns SET status = 'failed', error = 'The CSV upload was interrupted (server restart). Please re-upload the CSV.', updated_at = now()
       WHERE status = 'uploading' AND ($1 OR heartbeat_at IS NULL OR heartbeat_at < now() - interval '2 minutes')`,
      [singleInstance],
    );
    const byCampaign = new Map<string, number>();
    for (const r of requeued) byCampaign.set(r.campaign_id, (byCampaign.get(r.campaign_id) ?? 0) + 1);
    for (const [id, n] of byCampaign)
      await addEvent(pool, id, `Recovered ${n} interrupted batch(es) after a restart`, "warn");
    const icp = await q<{ id: string }>(pool, "SELECT id FROM campaigns WHERE icp_status = 'processing'");
    for (const r of icp) void processIcp(this.ctx, r.id).catch(() => undefined);
    if (requeued.length || resumed.length)
      log.info({ requeued: requeued.length, resumed: resumed.length }, "worker recovery");
    this.wake();
  }

  private async loop(): Promise<void> {
    const { pool, log } = this.ctx;
    while (!this.stopped) {
      this.wakeFlag = false;
      let ids: string[];
      try {
        ids = (
          await q<{ id: string }>(
            pool,
            "SELECT id FROM campaigns WHERE status IN ('queued','running') ORDER BY created_at",
          )
        ).map((r) => r.id);
      } catch (e) {
        log.warn({ err: (e as Error).message }, "worker: cannot list campaigns");
        await this.sleep(5_000);
        continue;
      }
      if (ids.length === 0) {
        // Idle: no DB polling. A standalone worker process (WORKER_MODE=worker) cannot be woken in-process
        // by the API, so it falls back to a slow poll.
        await this.sleep(this.ctx.env.WORKER_MODE === "worker" ? 10_000 : undefined);
        continue;
      }
      let progressed = false;
      for (const id of ids) {
        if (this.stopped) break;
        try {
          progressed = (await this.step(id, ids.length > 1)) || progressed;
          this.errors.delete(id);
        } catch (e) {
          if (this.crashed) break;
          const n = (this.errors.get(id) ?? 0) + 1;
          this.errors.set(id, n);
          const msg = (e as Error).message ?? String(e);
          log.error({ campaignId: id, err: msg, attempt: n }, "worker step failed");
          if (n >= 5) {
            await q(
              pool,
              "UPDATE campaigns SET status = 'failed', error = $2, updated_at = now() WHERE id = $1",
              [id, msg.slice(0, 500)],
            ).catch(() => undefined);
            await addEvent(pool, id, `Processing failed: ${msg}`, "error").catch(() => undefined);
            this.errors.delete(id);
          } else {
            await addEvent(
              pool,
              id,
              `Transient error (attempt ${n}/5), retrying: ${msg.slice(0, 200)}`,
              "warn",
            ).catch(() => undefined);
            await this.sleep(2_000 * n);
          }
        }
      }
      if (!progressed && !this.stopped) await this.sleep(3_000);
    }
  }

  /** Advance one campaign by one unit of work. Returns false when nothing could be done right now. */
  private async step(id: string, share: boolean): Promise<boolean> {
    const { pool } = this.ctx;
    const c = await q1<CampaignRow>(pool, CAMPAIGN_ROW_SQL, [id]);
    if (!c || (c.status !== "queued" && c.status !== "running")) return false;
    if (c.pause_requested) {
      await q(
        pool,
        "UPDATE campaigns SET status = 'paused', pause_requested = false, updated_at = now() WHERE id = $1",
        [id],
      );
      await addEvent(pool, id, `Paused (stage: ${c.stage.replace("_", " ")})`);
      return true;
    }
    if (c.status === "queued") {
      await q(
        pool,
        "UPDATE campaigns SET status = 'running', started_at = coalesce(started_at, now()), updated_at = now() WHERE id = $1",
        [id],
      );
      c.status = "running";
    }
    const s = await getSettings(this.ctx);
    this.ctx.llm.setConcurrency(s.llmConcurrency);
    switch (c.stage) {
      case "import":
        await q(pool, "UPDATE campaigns SET stage = 'preprocess' WHERE id = $1", [id]);
        return true;
      case "preprocess":
        await runPreprocess(this.ctx, id);
        return true;
      case "prompts":
        return this.promptsStep(c);
      case "finalize":
        await runFinalize(this.ctx, id);
        return true;
      case "done":
        await q(
          pool,
          "UPDATE campaigns SET status = 'completed', completed_at = coalesce(completed_at, now()) WHERE id = $1",
          [id],
        );
        return true;
      default:
        if (BATCH_STAGES.has(c.stage)) return this.batchStep(c, s, share);
        return false;
    }
  }

  private async promptsStep(c: CampaignRow): Promise<boolean> {
    const { pool } = this.ctx;
    if (c.icp_status !== "ready" || !c.current_company_prompt_id || !c.current_title_prompt_id) {
      try {
        await processIcp(this.ctx, c.id);
      } catch (e) {
        await q(
          pool,
          "UPDATE campaigns SET status = 'failed', error = $2, updated_at = now() WHERE id = $1",
          [c.id, `ICP processing failed: ${(e as Error).message}`.slice(0, 500)],
        );
      }
      return true;
    }
    if (c.review_prompts_before_scoring && !c.prompts_approved) {
      await q(
        pool,
        "UPDATE campaigns SET status = 'awaiting_prompt_review', updated_at = now() WHERE id = $1 AND status = 'running'",
        [c.id],
      );
      await addEvent(pool, c.id, "Prompts generated — waiting for review and approval before scoring");
      return true;
    }
    await q(pool, "UPDATE campaigns SET stage = 'company_fit', updated_at = now() WHERE id = $1", [c.id]);
    return true;
  }

  private async claim(campaignId: string, stage: string): Promise<BatchRow | undefined> {
    return q1<BatchRow>(
      this.ctx.pool,
      `UPDATE job_batches SET status = 'running', locked_by = $3, locked_at = now(), heartbeat_at = now(), attempts = attempts + 1
       WHERE id = (
         SELECT b.id FROM job_batches b JOIN campaigns c ON c.id = b.campaign_id
         WHERE b.campaign_id = $1 AND b.stage = $2::campaign_stage AND b.status = 'pending'
           AND c.status = 'running' AND NOT c.pause_requested
         ORDER BY b.batch_no FOR UPDATE OF b SKIP LOCKED LIMIT 1)
       RETURNING id, batch_no, item_keys, attempts`,
      [campaignId, stage, this.ctx.env.instanceId],
    );
  }

  private async batchStep(c: CampaignRow, s: Settings, share: boolean): Promise<boolean> {
    const { pool } = this.ctx;
    const stageName = c.stage as BatchStageName;
    const stage = this.stages[stageName];
    if (c.stage_meta[`${stageName}_planned`] !== true) {
      await stage.plan(c, s);
      return true;
    }

    const deadline = share ? Date.now() + 30_000 : Number.POSITIVE_INFINITY;
    const concurrency = stageName === "post_checks" ? 1 : s.llmConcurrency;
    const running = new Set<Promise<void>>();
    const state: { quota: QuotaExhaustedError | null; processed: number } = { quota: null, processed: 0 };

    for (;;) {
      while (!state.quota && !this.stopped && running.size < concurrency && Date.now() < deadline) {
        const b = await this.claim(c.id, stageName);
        if (!b) break;
        const p: Promise<void> = this.runBatch(stage, c, b, s)
          .then(() => {
            state.processed++;
          })
          .catch((e: unknown) => {
            if (e instanceof QuotaExhaustedError) state.quota = e;
          })
          .finally(() => running.delete(p));
        running.add(p);
      }
      if (running.size === 0) break;
      await Promise.race(running);
    }
    if (this.crashed) return false;
    if (state.quota) {
      await this.enterQuotaWait(c.id, state.quota);
      return true;
    }
    if (state.processed > 0) return true;

    const st = await q1<{ pending: number; running: number; stale: number }>(
      pool,
      `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
              count(*) FILTER (WHERE status = 'running')::int AS running,
              count(*) FILTER (WHERE status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at < now() - make_interval(secs => $3)))::int AS stale
       FROM job_batches WHERE campaign_id = $1 AND stage = $2::campaign_stage`,
      [c.id, stageName, this.ctx.env.STALE_BATCH_SECONDS],
    );
    if (!st) return false;
    if (st.pending > 0) return false; // not claimable right now (pause requested / status changed)
    if (st.stale > 0) {
      await q(
        pool,
        `UPDATE job_batches SET status = 'pending', locked_by = NULL WHERE campaign_id = $1 AND stage = $2::campaign_stage AND status = 'running'
           AND (heartbeat_at IS NULL OR heartbeat_at < now() - make_interval(secs => $3))`,
        [c.id, stageName, this.ctx.env.STALE_BATCH_SECONDS],
      );
      await addEvent(pool, c.id, `Recovered ${st.stale} stalled batch(es)`, "warn");
      return true;
    }
    if (st.running > 0) return false; // another worker instance owns them
    await stage.complete(c, s);
    return true;
  }

  private async runBatch(stage: BatchStage, c: CampaignRow, b: BatchRow, s: Settings): Promise<void> {
    this.inflight.add(b.id);
    try {
      await stage.process(c, b, s);
    } catch (e) {
      if (this.crashed) return;
      const { pool, log } = this.ctx;
      if (e instanceof QuotaExhaustedError) {
        // Not the batch's fault: give the attempt back and requeue.
        await q(
          pool,
          "UPDATE job_batches SET status = 'pending', locked_by = NULL, attempts = greatest(attempts - 1, 0) WHERE id = $1",
          [b.id],
        );
        throw e;
      }
      const msg = (e as Error).message ?? String(e);
      log.error({ campaignId: c.id, batch: b.batch_no, stage: stage.stage, err: msg }, "batch failed");
      const terminal = b.attempts >= MAX_BATCH_ATTEMPTS;
      await q(
        pool,
        "UPDATE job_batches SET status = $2::batch_status, locked_by = NULL, error = $3 WHERE id = $1",
        [b.id, terminal ? "failed" : "pending", msg.slice(0, 500)],
      );
      await addEvent(
        pool,
        c.id,
        terminal
          ? `Batch ${b.batch_no} (${stage.stage.replace("_", " ")}) failed permanently: ${msg.slice(0, 160)}`
          : `Batch ${b.batch_no} failed (attempt ${b.attempts}), will retry: ${msg.slice(0, 160)}`,
        terminal ? "error" : "warn",
      );
      if (!terminal) await new Promise((r) => setTimeout(r, 1_000 * b.attempts));
    } finally {
      this.inflight.delete(b.id);
    }
  }

  private async enterQuotaWait(campaignId: string, err: QuotaExhaustedError): Promise<void> {
    const { pool, env } = this.ctx;
    const delay = Math.min(
      Math.max(err.retryAt.getTime() - Date.now(), 5_000),
      env.QUOTA_RETRY_SECONDS * 1000,
    );
    const at = new Date(Date.now() + delay);
    const r = await q(
      pool,
      `UPDATE campaigns SET status = 'waiting_for_quota', quota_retry_at = $2, updated_at = now()
       WHERE id = $1 AND status = 'running' RETURNING id`,
      [campaignId, at],
    );
    if (r.length === 0) return;
    await addEvent(
      pool,
      campaignId,
      `LLM quota exhausted on all providers — waiting, next retry at ${at.toISOString().slice(11, 19)} UTC`,
      "warn",
    );
    this.scheduleQuotaRetry(campaignId, delay);
  }

  scheduleQuotaRetry(campaignId: string, delay: number): void {
    const prev = this.quotaTimers.get(campaignId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.quotaTimers.delete(campaignId);
      void q(
        this.ctx.pool,
        `UPDATE campaigns SET status = 'running', quota_retry_at = NULL, updated_at = now()
         WHERE id = $1 AND status = 'waiting_for_quota' AND NOT pause_requested`,
        [campaignId],
      )
        .then(() => this.wake())
        .catch(() => this.scheduleQuotaRetry(campaignId, 60_000));
    }, delay);
    t.unref();
    this.quotaTimers.set(campaignId, t);
  }
}
