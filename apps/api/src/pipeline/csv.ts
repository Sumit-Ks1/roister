/**
 * Small, fast streaming CSV reader for lead imports.
 *
 * Why not a library: csv-parse costs ~155 µs per 2 KB lead row, the largest share of import CPU (Render free is
 * 0.1 CPU); papaparse is fast but buffers an unclosed quoted field without bound (a broken 200 MB upload could
 * exhaust the 512 MB instance). This parser is ~4x faster than csv-parse with the same semantics we relied on:
 *
 * - RFC 4180 quoting: a field that STARTS with `"` is quoted; `""` inside it is a literal quote; quoted fields may
 *   contain delimiters and line breaks. A `"` inside an unquoted field is literal (csv-parse `relax_quotes`).
 * - Records end at CRLF or LF (a lone CR is data). Completely empty lines are skipped. A leading BOM is removed.
 * - Every non-empty record gets the next ordinal (1 = first data row after the header), good or bad, so the
 *   numbers users see match the rows of their file.
 * - Bad records (wrong column count, text after a closing quote, unterminated quote at end of file) are yielded
 *   as errors and parsing continues with the next record.
 * - A record longer than `maxRecordChars` aborts the import (almost always an unclosed quote swallowing the file):
 *   memory stays bounded no matter what is uploaded.
 */

export type CsvItem =
  | { kind: "header"; fields: string[] }
  | { kind: "row"; ordinal: number; fields: string[] }
  | { kind: "error"; ordinal: number; error: string; raw: string };

export class CsvTooLargeRecordError extends Error {
  constructor(
    public readonly ordinal: number,
    maxChars: number,
  ) {
    super(
      `Row ${ordinal} is longer than ${Math.round(maxChars / 1000)} KB — usually an unclosed quote. Fix the file and upload it again.`,
    );
  }
}

const QUOTE = 34; // "
const COMMA = 44; // ,
const LF = 10;
const CR = 13;

interface Parsed {
  fields: string[];
  /** Index just past the record terminator. */
  end: number;
  error: string | null;
}

/**
 * Parse one record starting at `start`. Returns null when the record is not complete in `s` (more input needed),
 * unless `final` is set, in which case the end of input terminates the record.
 */
function parseRecord(s: string, start: number, final: boolean): Parsed | null {
  const fields: string[] = [];
  const n = s.length;
  let i = start;
  let error: string | null = null;
  for (;;) {
    // ---- one field
    if (i < n && s.charCodeAt(i) === QUOTE) {
      let value = "";
      let from = i + 1;
      for (;;) {
        const q = s.indexOf('"', from);
        if (q === -1) {
          if (!final) return null;
          // Unterminated quote at end of input.
          fields.push(value + s.slice(from));
          return { fields, end: n, error: "Quote not closed before the end of the file" };
        }
        if (q + 1 >= n && !final) return null; // can't tell yet whether this is `""` or the closing quote
        if (s.charCodeAt(q + 1) === QUOTE) {
          value += s.slice(from, q + 1);
          from = q + 2;
          continue;
        }
        value += s.slice(from, q);
        i = q + 1;
        break;
      }
      // After the closing quote: delimiter, record end, or (malformed) more text.
      const c = i < n ? s.charCodeAt(i) : -1;
      if (c !== COMMA && c !== LF && c !== -1 && !(c === CR && s.charCodeAt(i + 1) === LF)) {
        if (c === CR && i + 1 >= n && !final) return null;
        error ??= "Unexpected text after a closing quote";
        // Keep the rest of the field literally so the raw excerpt is useful.
        let j = i;
        while (j < n) {
          const d = s.charCodeAt(j);
          if (d === COMMA || d === LF || (d === CR && s.charCodeAt(j + 1) === LF)) break;
          j++;
        }
        if (j >= n && !final) return null;
        value += s.slice(i, j);
        i = j;
      }
      fields.push(value);
    } else {
      // Unquoted: up to the next comma or line end. Quotes inside are literal.
      let j = i;
      while (j < n) {
        const d = s.charCodeAt(j);
        if (d === COMMA || d === LF) break;
        if (d === CR && j + 1 < n && s.charCodeAt(j + 1) === LF) break;
        j++;
      }
      if (j >= n && !final) return null;
      // A CR as the very last char of a non-final chunk might be half of CRLF.
      if (j === n - 1 && !final && s.charCodeAt(j) === CR) return null;
      fields.push(s.slice(i, j));
      i = j;
    }
    // ---- separator
    if (i >= n) return { fields, end: n, error }; // final: end of input ends the record
    const c = s.charCodeAt(i);
    if (c === COMMA) {
      i++;
      if (i >= n && !final) return null;
      continue;
    }
    if (c === LF) return { fields, end: i + 1, error };
    // CRLF
    return { fields, end: i + 2, error };
  }
}

/** True when the record at `start` is an empty line (zero chars before its terminator). */
function emptyLineLength(s: string, start: number): number {
  const c = s.charCodeAt(start);
  if (c === LF) return 1;
  if (c === CR && s.charCodeAt(start + 1) === LF) return 2;
  return 0;
}

export async function* readCsv(
  input: AsyncIterable<string | Buffer>,
  opts: { maxRecordChars?: number } = {},
): AsyncGenerator<CsvItem> {
  const max = opts.maxRecordChars ?? 1_000_000;
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let header: string[] | null = null;
  let ordinal = 0;
  let first = true;

  const drain = function* (final: boolean): Generator<CsvItem> {
    let pos = 0;
    while (pos < buf.length) {
      const empty = emptyLineLength(buf, pos);
      if (empty) {
        pos += empty;
        continue;
      }
      if (!final && buf.length - pos === 1 && buf.charCodeAt(pos) === CR) break; // maybe half a CRLF
      const r = parseRecord(buf, pos, final);
      if (!r) {
        if (buf.length - pos > max) throw new CsvTooLargeRecordError(ordinal + 1, max);
        break;
      }
      if (r.end - pos > max) throw new CsvTooLargeRecordError(ordinal + 1, max);
      const raw =
        r.error || (header && r.fields.length !== header.length)
          ? buf.slice(pos, Math.min(r.end, pos + 500))
          : "";
      pos = r.end;
      if (!header) {
        header = r.fields;
        yield { kind: "header", fields: r.fields };
        continue;
      }
      ordinal++;
      if (r.error) yield { kind: "error", ordinal, error: r.error, raw };
      else if (r.fields.length !== header.length)
        yield {
          kind: "error",
          ordinal,
          error: `Row has ${r.fields.length} column(s), expected ${header.length} (invalid record length)`,
          raw,
        };
      else yield { kind: "row", ordinal, fields: r.fields };
    }
    buf = buf.slice(pos);
  };

  for await (const chunk of input) {
    let text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    if (first && text.length) {
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      first = false;
    }
    buf += text;
    yield* drain(false);
  }
  buf += decoder.decode();
  if (first && buf.charCodeAt(0) === 0xfeff) buf = buf.slice(1);
  yield* drain(true);
}
