import { once } from "node:events";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { from as copyFrom } from "pg-copy-streams";
import {
  classifyEmail,
  cleanCompanyName,
  cleanFirstName,
  cleanLastName,
  companyDomainFromWebsite,
  companyKeyFor,
  field,
  fullNameOf,
  mapColumns,
  missingRequired,
  normalizeTitle,
  type ColumnMap,
} from "@roister/core";
import type { AppContext } from "../context.js";
import { q } from "../db/pool.js";
import { addEvent, HttpError } from "../services/common.js";
import { CsvTooLargeRecordError, readCsv } from "./csv.js";

const BATCH = 1000;
/**
 * Parsing buffered upload data never waits on I/O, so without an explicit yield one event-loop turn could
 * process thousands of rows. On a 0.1-CPU instance that starved everything else for seconds (healthz 1-16 s,
 * new DB connections timing out). Yielding every ~20 ms keeps the API responsive at negligible cost.
 */
const YIELD_EVERY_MS = 20;
const FIELD_LABELS: Record<string, string> = { email: "Email", title: "Title", companyName: "Company Name" };

interface LeadInsert {
  row_number: number;
  raw: Record<string, string>;
  clean: Record<string, string>;
  email_raw: string;
  email_norm: string;
  email_domain: string | null;
  title: string;
  title_norm: string;
  company_name: string;
  company_key: string;
  company_domain: string | null;
  website: string;
  first_name_clean: string;
  last_name_clean: string;
  full_name_clean: string;
  company_name_clean: string;
  preprocess_status: "ok" | "blank_email" | "malformed_email";
  final_status: "pending" | "dropped_blank_email" | "dropped_malformed_email";
}

/**
 * Per-row derivations done in Node while streaming (cheap, deterministic). `record` is the row keyed by header
 * WITHOUT empty values (stored as-is in `raw`; a missing key reads as "", so derivations are unaffected).
 */
export function deriveLead(rowNumber: number, record: Record<string, string>, map: ColumnMap): LeadInsert {
  const raw = record;
  const emailRaw = field(record, map, "email");
  const email = classifyEmail(emailRaw);
  const website = field(record, map, "companyWebsite");
  const companyName = field(record, map, "companyName") || field(record, map, "organization");
  const companyDomain = companyDomainFromWebsite(website);
  const title = field(record, map, "title");
  const first = cleanFirstName(field(record, map, "firstName"));
  const last = cleanLastName(field(record, map, "lastName"));
  const companyClean = cleanCompanyName(companyName);

  // Cleaned replacements keyed by the ORIGINAL header names (export = raw || clean || appended columns).
  const clean: Record<string, string> = {};
  if (map.firstName) clean[map.firstName] = first;
  if (map.lastName) clean[map.lastName] = last;
  if (map.fullName) clean[map.fullName] = fullNameOf(first, last) || field(record, map, "fullName");
  if (map.companyName) clean[map.companyName] = companyClean;
  if (map.organization && map.organization !== map.companyName)
    clean[map.organization] = cleanCompanyName(field(record, map, "organization"));
  if (map.companyNameForEmails)
    clean[map.companyNameForEmails] =
      cleanCompanyName(field(record, map, "companyNameForEmails")) || companyClean;

  return {
    row_number: rowNumber,
    raw,
    clean,
    email_raw: emailRaw.slice(0, 500),
    email_norm: email.norm.slice(0, 320),
    email_domain: email.domain,
    title,
    title_norm: normalizeTitle(title),
    company_name: companyName,
    company_key: companyKeyFor({
      companyDomain,
      emailDomain: email.status === "ok" ? email.domain : null,
      companyName,
    }),
    company_domain: companyDomain,
    website,
    first_name_clean: first,
    last_name_clean: last,
    full_name_clean: fullNameOf(first, last),
    company_name_clean: companyClean,
    preprocess_status: email.status,
    final_status:
      email.status === "blank_email"
        ? "dropped_blank_email"
        : email.status === "malformed_email"
          ? "dropped_malformed_email"
          : "pending",
  };
}

const COPY_SQL = `COPY leads (campaign_id, row_number, raw, clean, email_raw, email_norm, email_domain, title, title_norm,
  company_name, company_key, company_domain, website, first_name_clean, last_name_clean, full_name_clean,
  company_name_clean, preprocess_status, final_status) FROM STDIN`;

/** One value in COPY text format: \N for NULL; backslash, tab, LF and CR escaped; NUL (invalid in Postgres text) dropped. */
export function copyValue(v: string | number | null): string {
  if (v === null) return "\\N";
  const s = String(v);
  if (!/[\\\t\n\r\0]/.test(s)) return s;
  return s.replace(/[\\\t\n\r\0]/g, (c) =>
    c === "\\" ? "\\\\" : c === "\t" ? "\\t" : c === "\n" ? "\\n" : c === "\r" ? "\\r" : "",
  );
}

function copyLine(campaignId: string, l: LeadInsert): string {
  return (
    [
      campaignId,
      l.row_number,
      JSON.stringify(l.raw),
      JSON.stringify(l.clean),
      l.email_raw,
      l.email_norm,
      l.email_domain,
      l.title,
      l.title_norm,
      l.company_name,
      l.company_key,
      l.company_domain,
      l.website,
      l.first_name_clean,
      l.last_name_clean,
      l.full_name_clean,
      l.company_name_clean,
      l.preprocess_status,
      l.final_status,
    ]
      .map(copyValue)
      .join("\t") + "\n"
  );
}

export interface ImportResult {
  totalRows: number;
  imported: number;
  parseErrors: number;
  blank: number;
  malformed: number;
  headers: string[];
  ms: number;
}

/**
 * Stream a CSV straight into Postgres: readCsv -> per-row derivations -> one COPY. The `for await` loop gives
 * natural backpressure (the upload is read only as fast as Postgres accepts rows).
 */
export async function importCsv(
  ctx: AppContext,
  campaignId: string,
  filename: string,
  input: Readable,
): Promise<ImportResult> {
  const t0 = Date.now();
  // Re-upload replaces any previous rows for this campaign.
  await q(ctx.pool, "DELETE FROM leads WHERE campaign_id = $1", [campaignId]);
  await q(ctx.pool, "DELETE FROM import_errors WHERE campaign_id = $1", [campaignId]);
  await q(
    ctx.pool,
    `UPDATE campaigns SET status = 'uploading', stage = 'import', csv_filename = $2, total_rows = 0, imported = 0,
       parse_errors = 0, blank_email = 0, malformed_email = 0, duplicate_email = 0, after_preprocess = 0, error = NULL,
       updated_at = now() WHERE id = $1`,
    [campaignId, filename],
  );

  let headers: string[] = [];
  let map: ColumnMap = {};
  const errors: { row_number: number; raw_excerpt: string; error: string }[] = [];
  let parseErrors = 0;
  let imported = 0;
  let blank = 0;
  let malformed = 0;
  let maxOrdinal = 0;

  const setHeaders = (h: string[]) => {
    const seen = new Map<string, number>();
    headers = h.map((x) => {
      const name = x.trim() || "Column";
      const n = (seen.get(name) ?? 0) + 1;
      seen.set(name, n);
      return n === 1 ? name : `${name} (${n})`;
    });
    map = mapColumns(headers);
    const missing = missingRequired(map);
    if (missing.length)
      throw new HttpError(
        400,
        "missing_columns",
        `CSV is missing required column(s): ${missing.map((m) => FIELD_LABELS[m] ?? m).join(", ")}`,
      );
  };

  const flushErrors = async () => {
    if (errors.length === 0) return;
    const rows = errors.splice(0);
    await q(
      ctx.pool,
      `INSERT INTO import_errors (campaign_id, row_number, raw_excerpt, error)
       SELECT $1, x.row_number, x.raw_excerpt, x.error FROM jsonb_to_recordset($2::jsonb) AS x(row_number int, raw_excerpt text, error text)`,
      [campaignId, JSON.stringify(rows)],
    );
  };

  const reportProgress = async () => {
    await flushErrors();
    await q(
      ctx.pool,
      `UPDATE campaigns SET imported = $2, total_rows = $3, parse_errors = $4, blank_email = $5, malformed_email = $6,
         heartbeat_at = now(), updated_at = now() WHERE id = $1`,
      [campaignId, imported, maxOrdinal, parseErrors, blank, malformed],
    );
  };

  const client = await ctx.pool.connect();
  let clientBroken = false;
  // One COPY for the whole file on a dedicated connection: Postgres ingests while we parse the next rows,
  // the socket's backpressure keeps memory flat, and the import is atomic (a failure leaves no partial rows).
  try {
    const copy = client.query(copyFrom(COPY_SQL));
    const copyDone = finished(copy);
    copyDone.catch(() => undefined); // awaited below; avoid an unhandled rejection if the parser fails first
    let buf = "";
    let sinceProgress = 0;
    let lastYield = performance.now();
    try {
      for await (const item of readCsv(input)) {
        if (item.kind === "header") {
          setHeaders(item.fields);
          continue;
        }
        maxOrdinal = item.ordinal;
        if (item.kind === "error") {
          parseErrors++;
          errors.push({ row_number: item.ordinal, raw_excerpt: item.raw, error: item.error.slice(0, 300) });
        } else {
          const record: Record<string, string> = {};
          for (let i = 0; i < headers.length; i++) {
            const v = item.fields[i]!;
            if (v !== "") record[headers[i]!] = v;
          }
          const lead = deriveLead(item.ordinal, record, map);
          if (lead.preprocess_status === "blank_email") blank++;
          else if (lead.preprocess_status === "malformed_email") malformed++;
          imported++;
          buf += copyLine(campaignId, lead);
          if (buf.length >= 256 * 1024) {
            const ok = copy.write(buf);
            buf = "";
            if (!ok) await once(copy, "drain");
          }
        }
        if (performance.now() - lastYield >= YIELD_EVERY_MS) {
          await yieldToEventLoop();
          lastYield = performance.now();
        }
        if (++sinceProgress >= BATCH) {
          sinceProgress = 0;
          await reportProgress();
        }
      }
      if (buf) copy.write(buf);
      copy.end();
      await copyDone;
    } catch (e) {
      // Abort the COPY (the server rolls it back) and never return this connection to the pool mid-protocol.
      clientBroken = true;
      copy.destroy();
      if (e instanceof CsvTooLargeRecordError) throw new HttpError(400, "row_too_large", e.message);
      throw e;
    }
  } finally {
    client.release(clientBroken);
  }
  await reportProgress();
  if (headers.length === 0) throw new HttpError(400, "empty_csv", "The CSV file is empty");

  // Fresh statistics before the set-based stages: without them the planner still believes this campaign has
  // no rows and can pick nested loops that make the duplicate self-join quadratic (minutes instead of < 1 s).
  await q(ctx.pool, "ANALYZE leads");
  const ms = Date.now() - t0;
  await q(
    ctx.pool,
    `UPDATE campaigns SET status = 'draft', stage = 'preprocess', csv_headers = $2, column_map = $3, imported = $4,
       total_rows = $5, parse_errors = $6, blank_email = $7, malformed_email = $8, updated_at = now() WHERE id = $1`,
    [
      campaignId,
      JSON.stringify(headers),
      JSON.stringify(map),
      imported,
      maxOrdinal,
      parseErrors,
      blank,
      malformed,
    ],
  );
  await addEvent(
    ctx.pool,
    campaignId,
    `Imported ${imported.toLocaleString("en-US")} rows from ${filename} in ${(ms / 1000).toFixed(1)}s` +
      (parseErrors ? ` (${parseErrors} unparseable row(s) recorded)` : ""),
  );
  ctx.log.info(
    { campaignId, imported, parseErrors, ms, rowsPerSec: Math.round((imported / ms) * 1000) },
    "csv import done",
  );
  return { totalRows: maxOrdinal, imported, parseErrors, blank, malformed, headers, ms };
}
