import { parse } from "csv-parse/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/db/migrations.js";
import { q, q1 } from "../src/db/pool.js";
import { saveSettings, defaultSettings, resetSettingsCache } from "../src/services/common.js";
import { exportCsv } from "../src/services/leads.js";
import { ExportQuerySchema } from "@roister/shared";
import {
  counters,
  createCampaign,
  createHarness,
  SAMPLE_CSV,
  startDatabase,
  stopDatabase,
  waitFor,
  waitForStatus,
  type TestHarness,
} from "./helpers.js";

let h: TestHarness;
let baseline: Record<string, number>;
let baselineId: string;

beforeAll(async () => {
  const url = await startDatabase();
  h = await createHarness(url);
}, 240_000);

afterAll(async () => {
  await h?.close();
  await stopDatabase();
});

function assertInvariants(k: Record<string, number>) {
  // §8.3
  expect(k.imported).toBe(k.blank_email! + k.malformed_email! + k.duplicate_email! + k.after_preprocess!);
  // §8.8
  expect(k.after_preprocess).toBe(k.company_fit_leads! + k.company_no_fit_leads!);
  expect(k.company_fit_leads).toBe(k.title_fit_leads! + k.title_no_fit_leads!);
  expect(k.title_fit_leads).toBe(k.personal_email_dropped! + k.domain_mismatch_dropped! + k.final_qualified!);
}

describe("full pipeline on the sample CSV (mock LLM)", () => {
  it("runs end to end with the expected preprocessing counts and invariants", async () => {
    baselineId = await createCampaign(h, "Sample run");
    expect(await waitForStatus(h, baselineId, ["completed", "failed"])).toBe("completed");
    const k = await counters(h, baselineId);
    expect(k.total_rows).toBe(337);
    expect(k.imported).toBe(337);
    expect(k.parse_errors).toBe(0);
    expect(k.blank_email).toBe(114);
    expect(k.malformed_email).toBe(6);
    expect(k.duplicate_email).toBe(7);
    expect(k.after_preprocess).toBe(210);
    expect(k.companies_total).toBeGreaterThan(100);
    assertInvariants(k);
    // Mock LLM still qualifies somebody, so the post-fit and export paths are exercised.
    expect(k.company_fit_leads).toBeGreaterThan(0);
    expect(k.final_qualified).toBeGreaterThan(0);
    baseline = k;

    // Every lead has exactly one final status; final_leads == qualified.
    const st = await q<{ final_status: string; n: number }>(
      h.ctx.pool,
      "SELECT final_status, count(*)::int AS n FROM leads WHERE campaign_id = $1 GROUP BY 1",
      [baselineId],
    );
    expect(st.find((s) => s.final_status === "pending")).toBeUndefined();
    const fl = await q1<{ n: number }>(
      h.ctx.pool,
      "SELECT count(*)::int AS n FROM final_leads WHERE campaign_id = $1",
      [baselineId],
    );
    expect(fl!.n).toBe(k.final_qualified);
  });

  it("keeps the first occurrence of duplicate emails (case/whitespace variants)", async () => {
    const rows = await q<{ row_number: number; preprocess_status: string }>(
      h.ctx.pool,
      "SELECT row_number, preprocess_status FROM leads WHERE campaign_id = $1 AND email_norm = 'duplicate@acme.com' ORDER BY row_number",
      [baselineId],
    );
    expect(rows.map((r) => r.preprocess_status)).toEqual(["ok", "duplicate_email", "duplicate_email"]);
    expect(rows[0]!.row_number).toBe(2);
  });

  it("computes data checks for every preprocessed lead (drawer) with spec-table outcomes", async () => {
    const rows = await q<{
      email_norm: string;
      personal_email_check: string;
      domain_check: string;
      first_name_clean: string;
      company_name_clean: string;
    }>(
      h.ctx.pool,
      `SELECT email_norm, personal_email_check, domain_check, first_name_clean, company_name_clean FROM leads
       WHERE campaign_id = $1 AND email_norm IN ('jane@gmail.com','jamie@gmail.com','lee@otherco.com','pat@acme.io','jane@acme.com','robin@northwind.com')`,
      [baselineId],
    );
    const by = Object.fromEntries(rows.map((r) => [r.email_norm, r]));
    expect(by["jane@gmail.com"]!.personal_email_check).toBe("fail");
    expect(by["jamie@gmail.com"]!.personal_email_check).toBe("exception_keep");
    expect(by["jamie@gmail.com"]!.domain_check).toBe("match");
    expect(by["lee@otherco.com"]!.domain_check).toBe("mismatch");
    expect(by["pat@acme.io"]!.domain_check).toBe("variant_match");
    expect(by["jane@acme.com"]!.first_name_clean).toBe("Jane");
    expect(by["jane@acme.com"]!.company_name_clean).toBe("Acme");
    expect(by["robin@northwind.com"]!.company_name_clean).toBe("Northwind");
  });

  it("exports the qualified list as CSV that parses back with cleaned names", async () => {
    const r = await h.app.inject({ method: "GET", url: `/campaigns/${baselineId}/export.csv` });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-disposition"]).toMatch(/sample-run-qualified-\d{4}-\d{2}-\d{2}\.csv/);
    expect(r.rawPayload.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    const records = parse(r.rawPayload, { bom: true, columns: true }) as Record<string, string>[];
    expect(records.length).toBe(baseline.final_qualified);
    const headers = Object.keys(records[0]!);
    expect(headers.slice(0, 3)).toEqual(["First Name", "Last Name", "Full Name"]);
    expect(headers.slice(-8)).toEqual([
      "Company Fit",
      "Company Fit Reason",
      "Matched Segment",
      "Title Fit",
      "Title Tier",
      "Title Fit Reason",
      "Domain Check",
      "Final Status",
    ]);
    for (const rec of records) {
      expect(rec["Final Status"]).toBe("qualified");
      expect(rec["Company Fit"]).toBe("fit");
      expect(rec["Title Fit"]).toBe("fit");
      expect(rec["Company Name"]).not.toMatch(/,?\s+(Inc|LLC|Ltd|Corp)\.?$/i);
      expect(rec["First Name"]).not.toMatch(/^(Dr|Prof|Mr|Mrs|Ms)\.?\s/i);
      expect(rec["Full Name"]).toBe(`${rec["First Name"]} ${rec["Last Name"]}`.trim());
    }

    const all = await h.app.inject({ method: "GET", url: `/campaigns/${baselineId}/export.csv?scope=all` });
    expect((parse(all.rawPayload, { bom: true, columns: true }) as unknown[]).length).toBe(337);
    const src = await h.app.inject({ method: "GET", url: `/campaigns/${baselineId}/files/source.csv` });
    const srcRows = parse(src.rawPayload, { bom: true, columns: true }) as Record<string, string>[];
    expect(srcRows.length).toBe(337);
    expect(Object.keys(srcRows[0]!).length).toBe(49);
  });

  it("returns the database connection when an export is abandoned mid-stream", async () => {
    const busy = () => h.ctx.pool.totalCount - h.ctx.pool.idleCount;
    const before = busy();
    for (let i = 0; i < 8; i++) {
      // more aborted downloads than the pool has connections: a leak would hang the query below
      const { stream } = await exportCsv(h.ctx, baselineId, ExportQuerySchema.parse({ scope: "all" }));
      for await (const _chunk of stream) break; // break destroys the stream, like a client disconnect
    }
    await waitFor(async () => busy() <= before, 5_000);
    expect((await q1<{ n: number }>(h.ctx.pool, "SELECT 1 AS n"))?.n).toBe(1);
  });

  it("serves leads with filters, lead detail, prompts and overview", async () => {
    const list = await h.app.inject({
      method: "GET",
      url: `/campaigns/${baselineId}/leads?status=qualified&pageSize=10`,
    });
    const body = list.json<{ items: { id: string; finalStatus: string }[]; total: number }>();
    expect(body.total).toBe(baseline.final_qualified);
    expect(body.items.every((i) => i.finalStatus === "qualified")).toBe(true);
    const dropped = await h.app.inject({
      method: "GET",
      url: `/campaigns/${baselineId}/leads?status=dropped_blank_email`,
    });
    expect(dropped.json<{ total: number }>().total).toBe(114);
    const search = await h.app.inject({ method: "GET", url: `/campaigns/${baselineId}/leads?q=otherco` });
    expect(search.json<{ total: number }>().total).toBe(3);
    const detail = await h.app.inject({
      method: "GET",
      url: `/campaigns/${baselineId}/leads/${body.items[0]!.id}`,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json<{ companyResult: unknown }>().companyResult).toBeTruthy();
    const prompts = await h.app.inject({ method: "GET", url: `/campaigns/${baselineId}/prompts` });
    const p = prompts.json<{
      companyFit: { current: { instructions: string } };
      usedByFinalList: { companyPromptId: string };
    }>();
    expect(p.companyFit.current.instructions).toContain("Market Research");
    expect(p.usedByFinalList.companyPromptId).toBeTruthy();
    const d = await h.app.inject({ method: "GET", url: `/campaigns/${baselineId}` });
    expect(d.json<{ progress: number; status: string }>()).toMatchObject({
      progress: 100,
      status: "completed",
    });
  });

  it("edits a prompt (new version) and re-runs from title fit reusing the cache", async () => {
    const put = await h.app.inject({
      method: "PUT",
      url: `/campaigns/${baselineId}/prompts/title_fit`,
      payload: {
        instructions:
          "Primary: Chief Marketing Officer, Director of Sales. Secondary: VP of Strategy, Sales Manager. Edited.",
      },
    });
    expect(put.statusCode).toBe(200);
    const rr = await h.app.inject({
      method: "POST",
      url: `/campaigns/${baselineId}/rerun`,
      payload: { fromStage: "title_fit" },
    });
    expect(rr.statusCode).toBe(200);
    expect(await waitForStatus(h, baselineId, ["completed", "failed"])).toBe("completed");
    const k = await counters(h, baselineId);
    assertInvariants(k);
    expect(k.company_fit_leads).toBe(baseline.company_fit_leads);
    const v = await q1<{ n: number }>(
      h.ctx.pool,
      "SELECT count(*)::int AS n FROM campaign_prompts WHERE campaign_id = $1 AND kind = 'title_fit'",
      [baselineId],
    );
    expect(v!.n).toBe(2);
  });

  it("a second identical campaign is decided entirely from the global cache at planning time", async () => {
    const id = await createCampaign(h, "Cached run");
    expect(await waitForStatus(h, id, ["completed", "failed"])).toBe("completed");
    const k = await counters(h, id);
    const base = await counters(h, baselineId);
    expect(k.final_qualified).toBeGreaterThan(0);
    // Same results as the baseline's company stage, with no LLM batches planned.
    expect(k.company_fit_leads).toBe(baseline.company_fit_leads);
    const batches = await q1<{ n: number }>(
      h.ctx.pool,
      "SELECT count(*)::int AS n FROM job_batches WHERE campaign_id = $1 AND stage = 'company_fit'",
      [id],
    );
    expect(batches!.n).toBe(0);
    const ev = await q1<{ message: string }>(
      h.ctx.pool,
      "SELECT message FROM campaign_events WHERE campaign_id = $1 AND message LIKE 'Company fit: %unique%'",
      [id],
    );
    expect(ev!.message).toMatch(/, 0 to score with the LLM$/);
    const stats = await q1<{ calls: number }>(
      h.ctx.pool,
      "SELECT coalesce((llm_stats->>'calls')::int, 0) AS calls FROM campaigns WHERE id = $1",
      [id],
    );
    expect(stats!.calls).toBe(0);
    expect(base.final_qualified).toBeGreaterThan(0);
  });
});

describe("pause / resume / crash recovery", () => {
  beforeAll(async () => {
    resetSettingsCache();
    await saveSettings(h.ctx, {
      ...defaultSettings(h.ctx),
      companyBatchSize: 4,
      titleBatchSize: 5,
      llmConcurrency: 2,
    });
  });
  afterAll(async () => {
    h.llm.delayMs = 0;
    await saveSettings(h.ctx, defaultSettings(h.ctx));
  });

  it("pauses mid company fit, then resumes to the same final result", async () => {
    await q(h.ctx.pool, "DELETE FROM llm_cache"); // otherwise every company is a cache hit and no batch runs
    h.llm.delayMs = 60;
    const id = await createCampaign(h, "Pause run");
    await waitFor(async () => {
      const r = await q1<{ n: number }>(
        h.ctx.pool,
        "SELECT count(*)::int AS n FROM job_batches WHERE campaign_id = $1 AND stage = 'company_fit' AND status = 'done'",
        [id],
      );
      return (r?.n ?? 0) >= 3;
    });
    expect((await h.app.inject({ method: "POST", url: `/campaigns/${id}/pause` })).statusCode).toBe(200);
    expect(await waitForStatus(h, id, ["paused"])).toBe("paused");
    const mid = await q1<{ done: number; total: number; stage: string }>(
      h.ctx.pool,
      `SELECT (SELECT count(*)::int FROM job_batches WHERE campaign_id = $1 AND stage = 'company_fit' AND status = 'done') AS done,
              (SELECT count(*)::int FROM job_batches WHERE campaign_id = $1 AND stage = 'company_fit') AS total,
              (SELECT stage::text FROM campaigns WHERE id = $1) AS stage`,
      [id],
    );
    expect(mid!.stage).toBe("company_fit");
    expect(mid!.done).toBeLessThan(mid!.total);
    // Nothing runs while paused.
    await new Promise((r) => setTimeout(r, 400));
    const still = await q1<{ n: number }>(
      h.ctx.pool,
      "SELECT count(*)::int AS n FROM job_batches WHERE campaign_id = $1 AND status = 'running'",
      [id],
    );
    expect(still!.n).toBe(0);
    h.llm.delayMs = 0;
    expect((await h.app.inject({ method: "POST", url: `/campaigns/${id}/resume` })).statusCode).toBe(200);
    expect(await waitForStatus(h, id, ["completed", "failed"])).toBe("completed");
    const k = await counters(h, id);
    assertInvariants(k);
    expect({ ...k }).toEqual({
      ...baseline,
      companies_total: k.companies_total,
      titles_total: k.titles_total,
    });
  });

  it("recovers from a crash mid-batch and finishes with identical counts", async () => {
    await q(h.ctx.pool, "DELETE FROM llm_cache");
    h.llm.delayMs = 250;
    const id = await createCampaign(h, "Crash run");
    await waitFor(async () => {
      const r = await q1<{ done: number; running: number }>(
        h.ctx.pool,
        `SELECT count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'running')::int AS running
         FROM job_batches WHERE campaign_id = $1 AND stage = 'company_fit'`,
        [id],
      );
      return r && r.done >= 2 && r.running >= 1 ? r : undefined;
    });
    h.llm.hang = true; // in-flight LLM calls never return, like a killed process
    h.worker.crash(); // in-flight batches stay 'running' with the dead instance's lock
    const orphaned = await q1<{ n: number }>(
      h.ctx.pool,
      "SELECT count(*)::int AS n FROM job_batches WHERE campaign_id = $1 AND status = 'running'",
      [id],
    );
    expect(orphaned!.n).toBeGreaterThan(0);
    h.llm.delayMs = 0;
    h.llm.hang = false;
    await h.newWorker(); // boot recovery requeues the interrupted batches
    expect(await waitForStatus(h, id, ["completed", "failed"])).toBe("completed");
    const k = await counters(h, id);
    assertInvariants(k);
    expect(k.final_qualified).toBe(baseline.final_qualified);
    expect(k.company_fit_leads).toBe(baseline.company_fit_leads);
    expect(k.title_fit_leads).toBe(baseline.title_fit_leads);
    const events = await q<{ message: string }>(
      h.ctx.pool,
      "SELECT message FROM campaign_events WHERE campaign_id = $1",
      [id],
    );
    expect(events.some((e) => /Recovered \d+ interrupted batch/.test(e.message))).toBe(true);
  });

  // Deploy overlap: the old instance serves "start", then is stopped before its worker does anything, while
  // the new instance has already booted and gone idle. Simulated by a start request that wakes nobody.
  const startWithoutWake = async (id: string): Promise<void> => {
    const wake = h.ctx.wake;
    h.ctx.wake = () => undefined;
    try {
      const r = await h.app.inject({ method: "POST", url: `/campaigns/${id}/start` });
      expect(r.statusCode).toBe(200);
    } finally {
      h.ctx.wake = wake;
    }
  };
  const statusOf = async (id: string) =>
    (await q1<{ status: string }>(h.ctx.pool, "SELECT status FROM campaigns WHERE id = $1", [id]))!.status;

  it("deploy overlap: a campaign nobody woke is picked up when its progress is read", async () => {
    const id = await createCampaign(h, "Overlap: progress", undefined, { start: false });
    await startWithoutWake(id);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await statusOf(id)).toBe("queued"); // the idle worker does not poll
    const r = await h.app.inject({ method: "GET", url: `/campaigns/${id}/progress` });
    expect(r.statusCode).toBe(200);
    expect(await waitForStatus(h, id, ["completed", "failed"])).toBe("completed");
  });

  it("deploy overlap: a newly booted worker picks up work queued after its boot (post-boot recheck)", async () => {
    const id = await createCampaign(h, "Overlap: recheck", undefined, { start: false });
    await h.newWorker([1.5]); // boots and goes idle: nothing is queued yet
    await startWithoutWake(id);
    expect(await statusOf(id)).toBe("queued");
    expect(await waitForStatus(h, id, ["completed", "failed"])).toBe("completed");
  });
});

describe("robustness", () => {
  it("records unparseable rows and continues with the rest", async () => {
    const text = SAMPLE_CSV.toString("utf8");
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(eol);
    // Data row 1 has too few columns, row 2 (bare LF ending) too; a row with too many columns is appended at the end.
    lines.splice(1, 0, "Broken,Row,Only Three Columns\nAlso,Broken");
    const broken = Buffer.from(`${lines.join(eol).trimEnd()}${eol}${"x,".repeat(60)}x${eol}`, "utf8");
    const id = await createCampaign(h, "Broken rows", broken, { start: false });
    const k = await counters(h, id);
    expect(k.parse_errors).toBe(3);
    expect(k.imported).toBe(337);
    expect(k.total_rows).toBe(340);
    const errs = await h.app.inject({ method: "GET", url: `/campaigns/${id}/import-errors` });
    const items = errs.json<{ items: { rowNumber: number; error: string }[] }>().items;
    expect(items.map((i) => i.rowNumber)).toEqual([1, 2, 340]);
    expect(items[0]!.error).toMatch(/column|length/i);
    await h.app.inject({ method: "POST", url: `/campaigns/${id}/start` });
    expect(await waitForStatus(h, id, ["completed", "failed"])).toBe("completed");
    const after = await counters(h, id);
    expect(after.after_preprocess).toBe(210);
  });

  it("rejects a CSV without required columns and a non-PDF ICP", async () => {
    const c = await h.app.inject({ method: "POST", url: "/campaigns", payload: { name: "Bad files" } });
    const id = c.json<{ id: string }>().id;
    const { multipart } = await import("./helpers.js");
    const badCsv = multipart("x.csv", "text/csv", Buffer.from("Name,Phone\nA,1\n"));
    const r1 = await h.app.inject({ method: "PUT", url: `/campaigns/${id}/csv`, ...badCsv });
    expect(r1.statusCode).toBe(400);
    expect(r1.json<{ error: { message: string } }>().error.message).toMatch(/Email/);
    const notPdf = multipart("icp.pdf", "application/pdf", Buffer.from("hello"));
    const r2 = await h.app.inject({ method: "PUT", url: `/campaigns/${id}/icp`, ...notPdf });
    expect(r2.statusCode).toBe(400);
    const r3 = await h.app.inject({ method: "POST", url: `/campaigns/${id}/start` });
    expect(r3.statusCode).toBe(400);
  });

  it("waits for quota when every provider is exhausted, then continues automatically", async () => {
    await q(h.ctx.pool, "DELETE FROM llm_cache");
    h.llm.quotaFailures = 1;
    const id = await createCampaign(h, "Quota run");
    expect(await waitForStatus(h, id, ["waiting_for_quota", "completed"])).toBe("waiting_for_quota");
    expect(await waitForStatus(h, id, ["completed", "failed"], 60_000)).toBe("completed");
    const k = await counters(h, id);
    assertInvariants(k);
    expect(k.final_qualified).toBe(baseline.final_qualified);
  });

  it("retries ICP processing after a transient database error instead of failing", async () => {
    const pool = h.ctx.pool;
    const original = pool.query.bind(pool);
    let injected = 0;
    // fail the first read of the ICP the way a starved instance does (connect timeout), then behave
    pool.query = ((text: unknown, ...rest: unknown[]) => {
      if (!injected && typeof text === "string" && text.includes("SELECT icp_pdf")) {
        injected++;
        return Promise.reject(new Error("Connection terminated due to connection timeout"));
      }
      return (original as (...a: unknown[]) => unknown)(text, ...rest);
    }) as typeof pool.query;
    try {
      const id = await createCampaign(h, "Transient ICP error");
      expect(await waitForStatus(h, id, ["completed", "failed"])).toBe("completed");
      expect(injected).toBe(1);
      const events = await q<{ message: string }>(
        pool,
        "SELECT message FROM campaign_events WHERE campaign_id = $1",
        [id],
      );
      expect(events.some((e) => e.message.includes("ICP processing failed"))).toBe(false);
    } finally {
      pool.query = original;
    }
  });

  it("healthz does not need the database; readyz does", async () => {
    const r = await h.app.inject({ method: "GET", url: "/healthz" });
    expect(r.json<{ ok: boolean }>().ok).toBe(true);
    const ready = await h.app.inject({ method: "GET", url: "/readyz" });
    expect(ready.json<{ migration: string }>().migration).toBe(MIGRATIONS.at(-1)!.id);
  });
});
