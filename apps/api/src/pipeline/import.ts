import type { Readable } from "node:stream";
import { parse } from "csv-parse";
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

const BATCH = 1000;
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

/** Per-row derivations done in Node while streaming (cheap, deterministic). */
export function deriveLead(rowNumber: number, record: Record<string, string>, map: ColumnMap): LeadInsert {
  const raw: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) if (v !== "" && v !== undefined && v !== null) raw[k] = v;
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
    clean[map.companyNameForEmails] = cleanCompanyName(field(record, map, "companyNameForEmails")) || companyClean;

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
    company_key: companyKeyFor({ companyDomain, emailDomain: email.status === "ok" ? email.domain : null, companyName }),
    company_domain: companyDomain,
    website,
    first_name_clean: first,
    last_name_clean: last,
    full_name_clean: fullNameOf(first, last),
    company_name_clean: companyClean,
    preprocess_status: email.status,
    final_status:
      email.status === "blank_email" ? "dropped_blank_email" : email.status === "malformed_email" ? "dropped_malformed_email" : "pending",
  };
}

const INSERT_SQL = `
INSERT INTO leads (campaign_id, row_number, raw, clean, email_raw, email_norm, email_domain, title, title_norm,
  company_name, company_key, company_domain, website, first_name_clean, last_name_clean, full_name_clean,
  company_name_clean, preprocess_status, final_status)
SELECT $1, x.row_number, x.raw, x.clean, x.email_raw, x.email_norm, x.email_domain, x.title, x.title_norm,
  x.company_name, x.company_key, x.company_domain, x.website, x.first_name_clean, x.last_name_clean, x.full_name_clean,
  x.company_name_clean, x.preprocess_status::preprocess_status, x.final_status::final_status
FROM jsonb_to_recordset($2::jsonb) AS x(row_number int, raw jsonb, clean jsonb, email_raw text, email_norm text,
  email_domain text, title text, title_norm text, company_name text, company_key text, company_domain text, website text,
  first_name_clean text, last_name_clean text, full_name_clean text, company_name_clean text,
  preprocess_status text, final_status text)`;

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
 * Stream a CSV straight into Postgres: csv-parse -> 1,000-row batches -> one INSERT each. The `for await`
 * loop gives natural backpressure (the upload is read only as fast as Postgres accepts rows).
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
  const skips: { records: number; error: string; raw: string }[] = [];
  let skipCursor = 0;
  let skipsBefore = 0;
  let batch: LeadInsert[] = [];
  let imported = 0;
  let blank = 0;
  let malformed = 0;
  let maxOrdinal = 0;

  const parser = input.pipe(
    parse({
      bom: true,
      columns: (h: string[]) => {
        const seen = new Map<string, number>();
        headers = h.map((x) => {
          const name = String(x ?? "").replace(/^\uFEFF/, "").trim() || "Column";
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
        return headers;
      },
      relax_quotes: true,
      // Accept CRLF and LF (files edited on different OSes can mix them).
      record_delimiter: ["\r\n", "\n"],
      skip_empty_lines: true,
      skip_records_with_error: true,
      info: true,
      raw: true,
      max_record_size: 1_000_000,
      on_skip: (err, raw) => {
        skips.push({
          // CsvError carries parser context (records parsed so far) as untyped extra fields.
          records: Number((err as unknown as { records?: number } | undefined)?.records ?? 0),
          error: (err?.message ?? "unparseable row").slice(0, 300),
          raw: (raw ?? "").slice(0, 500),
        });
        return undefined;
      },
    }),
  );

  const flushErrors = async () => {
    // A skipped row's ordinal = good records parsed before it + skips before it + 1 (independent of timing).
    const rows: { row_number: number; raw_excerpt: string; error: string }[] = [];
    while (skipCursor < skips.length) {
      const s = skips[skipCursor]!;
      rows.push({ row_number: s.records + skipCursor + 1, raw_excerpt: s.raw, error: s.error });
      skipCursor++;
    }
    if (rows.length === 0) return;
    maxOrdinal = Math.max(maxOrdinal, ...rows.map((r) => r.row_number));
    await q(
      ctx.pool,
      `INSERT INTO import_errors (campaign_id, row_number, raw_excerpt, error)
       SELECT $1, x.row_number, x.raw_excerpt, x.error FROM jsonb_to_recordset($2::jsonb) AS x(row_number int, raw_excerpt text, error text)`,
      [campaignId, JSON.stringify(rows)],
    );
  };

  const flush = async () => {
    const rows = batch;
    batch = [];
    if (rows.length) await q(ctx.pool, INSERT_SQL, [campaignId, JSON.stringify(rows)]);
    await flushErrors();
    await q(
      ctx.pool,
      `UPDATE campaigns SET imported = $2, total_rows = $3, parse_errors = $4, blank_email = $5, malformed_email = $6,
         heartbeat_at = now(), updated_at = now() WHERE id = $1`,
      [campaignId, imported, maxOrdinal, skipCursor, blank, malformed],
    );
  };

  for await (const chunk of parser as AsyncIterable<{ record: Record<string, string>; info: { records: number } }>) {
    const k = chunk.info.records;
    while (skipsBefore < skips.length && (skips[skipsBefore]?.records ?? 0) < k) skipsBefore++;
    const ordinal = k + skipsBefore;
    maxOrdinal = Math.max(maxOrdinal, ordinal);
    const lead = deriveLead(ordinal, chunk.record, map);
    if (lead.preprocess_status === "blank_email") blank++;
    else if (lead.preprocess_status === "malformed_email") malformed++;
    imported++;
    batch.push(lead);
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  if (headers.length === 0) throw new HttpError(400, "empty_csv", "The CSV file is empty");

  const ms = Date.now() - t0;
  await q(
    ctx.pool,
    `UPDATE campaigns SET status = 'draft', stage = 'preprocess', csv_headers = $2, column_map = $3, imported = $4,
       total_rows = $5, parse_errors = $6, blank_email = $7, malformed_email = $8, updated_at = now() WHERE id = $1`,
    [campaignId, JSON.stringify(headers), JSON.stringify(map), imported, maxOrdinal, skipCursor, blank, malformed],
  );
  await addEvent(
    ctx.pool,
    campaignId,
    `Imported ${imported.toLocaleString("en-US")} rows from ${filename} in ${(ms / 1000).toFixed(1)}s` +
      (skipCursor ? ` (${skipCursor} unparseable row(s) recorded)` : ""),
  );
  ctx.log.info({ campaignId, imported, parseErrors: skipCursor, ms, rowsPerSec: Math.round((imported / ms) * 1000) }, "csv import done");
  return { totalRows: maxOrdinal, imported, parseErrors: skipCursor, blank, malformed, headers, ms };
}
