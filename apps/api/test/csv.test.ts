import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "csv-parse/sync";
import { describe, expect, it } from "vitest";
import { CsvTooLargeRecordError, readCsv, type CsvItem } from "../src/pipeline/csv.js";

const SAMPLE = readFileSync(resolve(__dirname, "../../../samples/roister_market_research_mixed.csv"));

async function collect(chunks: (string | Buffer)[], max?: number): Promise<CsvItem[]> {
  async function* gen() {
    for (const c of chunks) yield c;
  }
  const out: CsvItem[] = [];
  for await (const it of readCsv(gen(), { maxRecordChars: max })) out.push(it);
  return out;
}

/** Split into random-sized chunks (1..maxSize chars) with a deterministic PRNG. */
function randomChunks(s: string, seed: number, maxSize: number): string[] {
  let x = seed;
  const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const out: string[] = [];
  for (let i = 0; i < s.length;) {
    const n = 1 + Math.floor(rnd() * maxSize);
    out.push(s.slice(i, i + n));
    i += n;
  }
  return out;
}

/** The previous implementation's semantics (csv-parse, relaxed quotes, skip bad records). */
function csvParseReference(s: string): { header: string[]; rows: string[][]; skipped: number } {
  let skipped = 0;
  const all = parse(s, {
    bom: true,
    relax_quotes: true,
    record_delimiter: ["\r\n", "\n"],
    skip_empty_lines: true,
    skip_records_with_error: true,
    relax_column_count: false,
    on_skip: () => {
      skipped++;
      return undefined;
    },
  }) as string[][];
  return { header: all[0]!, rows: all.slice(1), skipped };
}

const rowsOf = (items: CsvItem[]) =>
  items.filter((i) => i.kind === "row").map((i) => (i as { fields: string[] }).fields);
const errorsOf = (items: CsvItem[]) =>
  items.filter((i) => i.kind === "error") as Extract<CsvItem, { kind: "error" }>[];

describe("readCsv", () => {
  it("matches csv-parse field-for-field on the sample file", async () => {
    const text = SAMPLE.toString("utf8");
    const ref = csvParseReference(text);
    const items = await collect([SAMPLE]);
    expect(items[0]).toEqual({ kind: "header", fields: ref.header });
    expect(rowsOf(items)).toEqual(ref.rows);
    expect(errorsOf(items)).toHaveLength(ref.skipped);
    expect(rowsOf(items)).toHaveLength(337);
  });

  it("gives identical results for any chunking (CRLF, quotes and escapes split across chunks)", async () => {
    const text = SAMPLE.toString("utf8");
    const whole = await collect([text]);
    for (const [seed, size] of [
      [1, 1],
      [2, 3],
      [3, 17],
      [4, 4096],
    ] as const) {
      expect(await collect(randomChunks(text, seed, size))).toEqual(whole);
    }
    // Byte chunks that split multi-byte UTF-8 characters.
    const bytes: Buffer[] = [];
    for (let i = 0; i < SAMPLE.length; i += 7) bytes.push(SAMPLE.subarray(i, i + 7));
    expect(await collect(bytes)).toEqual(whole);
  });

  it("handles quoting rules: escapes, embedded delimiters/newlines, literal mid-field quotes, CRLF and LF", async () => {
    const text = '﻿a,b,c\r\n"x ""q"", y","line1\nline2",plain\nab"c,"",\r\n\r\n\n1,2,3';
    const items = await collect(randomChunks(text, 9, 2));
    expect(items[0]).toEqual({ kind: "header", fields: ["a", "b", "c"] });
    expect(rowsOf(items)).toEqual([
      ['x "q", y', "line1\nline2", "plain"],
      ['ab"c', "", ""],
      ["1", "2", "3"],
    ]);
    expect(items.filter((i) => i.kind !== "header").map((i) => (i as { ordinal: number }).ordinal)).toEqual([
      1, 2, 3,
    ]);
  });

  it("reports bad records with their ordinal and keeps going", async () => {
    const text = 'a,b\n1,2\nonly-one\n"bad"x,2\n3,4\n5,6,7\n"never closed,8\n';
    const items = await collect(randomChunks(text, 5, 3));
    expect(rowsOf(items)).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
    const errs = errorsOf(items);
    expect(errs.map((e) => e.ordinal)).toEqual([2, 3, 5, 6]);
    expect(errs[0]!.error).toMatch(/column/);
    expect(errs[1]!.error).toMatch(/closing quote/);
    expect(errs[3]!.error).toMatch(/Quote not closed/);
  });

  it("aborts with a clear error instead of buffering an endless record", async () => {
    const text = `a,b\n1,"${"z".repeat(5000)}`;
    await expect(collect(randomChunks(text, 7, 100), 1000)).rejects.toBeInstanceOf(CsvTooLargeRecordError);
  });

  it("agrees with csv-parse on randomly generated valid CSV", async () => {
    let x = 42;
    const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const atoms = ["a", "Zoë", " ", ",", '"', "\n", "\r\n", "\r", "x y", "😀", "é", "1"];
    const field = () => {
      let v = "";
      const len = Math.floor(rnd() * 6);
      for (let i = 0; i < len; i++) v += atoms[Math.floor(rnd() * atoms.length)];
      return /[",\r\n]/.test(v) || v === "" ? `"${v.replace(/"/g, '""')}"` : v;
    };
    for (let file = 0; file < 20; file++) {
      const cols = 1 + Math.floor(rnd() * 6);
      const lines: string[] = [];
      for (let r = 0; r < 40; r++) lines.push(Array.from({ length: cols }, field).join(","));
      const text = lines.join(rnd() < 0.5 ? "\n" : "\r\n");
      const ref = parse(text, {
        bom: true,
        record_delimiter: ["\r\n", "\n"],
        skip_empty_lines: true,
      }) as string[][];
      const items = await collect(randomChunks(text, file + 1, 5));
      const got = items.filter((i) => i.kind !== "error").map((i) => (i as { fields: string[] }).fields);
      expect(got).toEqual(ref);
    }
  });
});
