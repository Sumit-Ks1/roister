import { pipeline, Transform, type Readable } from "node:stream";
import QueryStream from "pg-query-stream";
import { stringify } from "csv-stringify";
import { csvSafeCell } from "@roister/core";
import {
  EXPORT_APPENDED_COLUMNS,
  type ExportQuery,
  type LeadDetail,
  type LeadRow,
  type LeadsQuery,
  type Paged,
} from "@roister/shared";
import type { AppContext } from "../context.js";
import { q, q1 } from "../db/pool.js";
import { EXPORT_JOINS_SQL, EXPORT_ROW_SQL } from "../pipeline/finalize.js";
import { loadCampaign } from "./campaigns.js";
import { HttpError } from "./common.js";

type Filters = Omit<LeadsQuery, "page" | "pageSize" | "sort">;

/** Parameterised WHERE builder (values are always bound, never concatenated). */
function buildWhere(campaignId: string, f: Filters, ids?: number[]): { where: string; params: unknown[] } {
  const params: unknown[] = [campaignId];
  const conds = ["l.campaign_id = $1"];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  for (const [col, v] of [
    ["l.company_fit", f.companyFit],
    ["l.title_fit", f.titleFit],
  ] as const) {
    if (v === "all") continue;
    conds.push(v === "none" ? `${col} IS NULL` : `${col} = ${p(v)}::fit_value`);
  }
  if (f.status === "dropped") conds.push("l.final_status NOT IN ('qualified', 'pending')");
  else if (f.status !== "all") conds.push(`l.final_status = ${p(f.status)}::final_status`);
  if (f.q) {
    const like = p(`%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    conds.push(
      `(l.email_norm ILIKE ${like} OR l.email_raw ILIKE ${like} OR l.first_name_clean ILIKE ${like} OR l.last_name_clean ILIKE ${like} OR l.company_name_clean ILIKE ${like} OR l.title ILIKE ${like})`,
    );
  }
  if (ids && ids.length) conds.push(`l.id = ANY(${p(ids)}::bigint[])`);
  return { where: conds.join(" AND "), params };
}

const SORTS: Record<LeadsQuery["sort"], string> = {
  row: "l.row_number",
  email: "l.email_norm, l.row_number",
  company: "l.company_name_clean, l.row_number",
  status: "l.final_status, l.row_number",
};

export async function listLeads(
  ctx: AppContext,
  campaignId: string,
  query: LeadsQuery,
): Promise<Paged<LeadRow>> {
  const { where, params } = buildWhere(campaignId, query);
  const offset = (query.page - 1) * query.pageSize;
  const rows = await q<{
    id: number;
    row_number: number;
    email: string;
    first_name_clean: string | null;
    last_name_clean: string | null;
    company_name_clean: string | null;
    title: string | null;
    company_fit: LeadRow["companyFit"];
    title_fit: LeadRow["titleFit"];
    final_status: LeadRow["finalStatus"];
  }>(
    ctx.pool,
    `SELECT l.id, l.row_number, coalesce(nullif(l.email_norm, ''), l.email_raw, '') AS email, l.first_name_clean, l.last_name_clean,
            l.company_name_clean, l.title, l.company_fit, l.title_fit, l.final_status
     FROM leads l WHERE ${where} ORDER BY ${SORTS[query.sort]} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, query.pageSize, offset],
  );
  const total = await q1<{ n: number }>(
    ctx.pool,
    `SELECT count(*)::int AS n FROM leads l WHERE ${where}`,
    params,
  );
  return {
    items: rows.map((r) => ({
      id: String(r.id),
      rowNumber: r.row_number,
      email: r.email,
      firstName: r.first_name_clean ?? "",
      lastName: r.last_name_clean ?? "",
      company: r.company_name_clean ?? "",
      title: r.title ?? "",
      companyFit: r.company_fit,
      titleFit: r.title_fit,
      finalStatus: r.final_status,
    })),
    total: total?.n ?? 0,
    page: query.page,
    pageSize: query.pageSize,
  };
}

export async function getLead(ctx: AppContext, campaignId: string, leadId: number): Promise<LeadDetail> {
  const r = await q1<Record<string, unknown>>(
    ctx.pool,
    `SELECT l.*, cc.fit AS c_fit, cc.confidence AS c_conf, cc.reason AS c_reason, cc.matched_segment AS c_seg, cc.source AS c_source,
            cc.gate_result AS c_gate, cc.gate_reason AS c_gate_reason,
            ct.fit AS t_fit, ct.tier AS t_tier, ct.confidence AS t_conf, ct.reason AS t_reason, ct.source AS t_source
     FROM leads l ${EXPORT_JOINS_SQL}
     WHERE l.campaign_id = $1 AND l.id = $2`,
    [campaignId, leadId],
  );
  if (!r) throw new HttpError(404, "not_found", "Lead not found");
  const s = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  const companyFit = (r.company_fit ?? null) as LeadDetail["companyFit"];
  const titleFit = (r.title_fit ?? null) as LeadDetail["titleFit"];
  return {
    id: String(r.id),
    rowNumber: Number(r.row_number),
    email: s("email_norm") || s("email_raw") || "",
    emailRaw: s("email_raw") ?? "",
    emailDomain: s("email_domain"),
    companyDomain: s("company_domain"),
    companyKey: s("company_key"),
    firstName: s("first_name_clean") ?? "",
    lastName: s("last_name_clean") ?? "",
    company: s("company_name_clean") ?? "",
    title: s("title") ?? "",
    titleNorm: s("title_norm") ?? "",
    preprocessStatus: r.preprocess_status as LeadDetail["preprocessStatus"],
    companyFit,
    titleFit,
    titleTier: (r.title_tier ?? null) as LeadDetail["titleTier"],
    personalEmailCheck: (r.personal_email_check ?? null) as LeadDetail["personalEmailCheck"],
    domainCheck: (r.domain_check ?? null) as LeadDetail["domainCheck"],
    domainCheckReason: s("domain_check_reason"),
    finalStatus: r.final_status as LeadDetail["finalStatus"],
    companyResult:
      r.c_gate !== null && r.c_gate !== undefined
        ? {
            fit: (r.c_fit ?? null) as LeadDetail["companyFit"],
            confidence: r.c_conf === null ? null : Number(r.c_conf),
            reason: s("c_reason"),
            matchedSegment: s("c_seg"),
            source: s("c_source"),
            gateResult: s("c_gate"),
            gateReason: s("c_gate_reason"),
          }
        : null,
    titleResult:
      companyFit === "fit" && r.t_fit !== undefined
        ? {
            fit: (r.t_fit ?? null) as LeadDetail["titleFit"],
            tier: s("t_tier"),
            confidence: r.t_conf === null ? null : Number(r.t_conf),
            reason: s("t_reason"),
            source: s("t_source"),
          }
        : null,
    original: (r.raw ?? {}) as Record<string, string>,
    cleaned: (r.clean ?? {}) as Record<string, string>,
  };
}

const slug = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .toLowerCase()
    .slice(0, 60) || "campaign";

/** Stream rows from a DB cursor -> csv-stringify (BOM, injection-safe cells). Flat memory for any size. */
async function streamRows(
  ctx: AppContext,
  sqlText: string,
  params: unknown[],
  headers: string[],
  pick: (row: Record<string, unknown>) => Record<string, unknown>,
): Promise<Readable> {
  const client = await ctx.pool.connect();
  const rows = client.query(new QueryStream(sqlText, params, { batchSize: 500 }));
  const toCells = new Transform({
    objectMode: true,
    transform(row: Record<string, unknown>, _enc, cb) {
      const obj = pick(row);
      cb(
        null,
        headers.map((h) => csvSafeCell(obj[h] ?? "")),
      );
    },
  });
  const out = stringify({ header: true, columns: headers, bom: true });
  // pipeline (not .pipe) so a query error or a client disconnect destroys every stage: the response is
  // aborted instead of hanging, and a connection with an unfinished cursor is discarded, not pooled.
  pipeline(rows, toCells, out, (err) => client.release(err ? true : undefined));
  return out;
}

export async function exportCsv(
  ctx: AppContext,
  campaignId: string,
  query: ExportQuery,
): Promise<{ stream: Readable; filename: string }> {
  const c = await loadCampaign(ctx, campaignId);
  const headers = [...c.csvHeaders, ...EXPORT_APPENDED_COLUMNS];
  const ids = query.ids
    ? query.ids
        .split(",")
        .map((x) => Number.parseInt(x, 10))
        .filter((n) => Number.isFinite(n) && n > 0)
        .slice(0, 10_000)
    : undefined;
  const date = new Date().toISOString().slice(0, 10);
  let sqlText: string;
  let params: unknown[];
  if (query.scope === "qualified" && !ids?.length) {
    sqlText = "SELECT export_row FROM final_leads WHERE campaign_id = $1 ORDER BY row_number";
    params = [campaignId];
  } else {
    const f: Filters =
      query.scope === "all" ? { companyFit: "all", titleFit: "all", status: "all", q: "" } : query;
    const w = buildWhere(campaignId, f, ids);
    sqlText = `SELECT ${EXPORT_ROW_SQL} AS export_row FROM leads l ${EXPORT_JOINS_SQL} WHERE ${w.where} ORDER BY l.row_number`;
    params = w.params;
  }
  const stream = await streamRows(
    ctx,
    sqlText,
    params,
    headers,
    (r) => (r.export_row ?? {}) as Record<string, unknown>,
  );
  const kind =
    query.scope === "qualified" && !ids?.length
      ? "qualified"
      : ids?.length
        ? "selected"
        : query.scope === "all"
          ? "all"
          : "filtered";
  return { stream, filename: `${slug(c.name)}-${kind}-${date}.csv` };
}

export async function sourceCsv(
  ctx: AppContext,
  campaignId: string,
): Promise<{ stream: Readable; filename: string }> {
  const c = await loadCampaign(ctx, campaignId);
  if (!c.csvHeaders.length) throw new HttpError(404, "not_found", "No CSV uploaded");
  const stream = await streamRows(
    ctx,
    "SELECT raw FROM leads WHERE campaign_id = $1 ORDER BY row_number",
    [campaignId],
    c.csvHeaders,
    (r) => (r.raw ?? {}) as Record<string, unknown>,
  );
  return { stream, filename: c.csvFilename ?? `${slug(c.name)}-source.csv` };
}
