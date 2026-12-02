/**
 * Generate a large leads CSV with the same 49-column structure as the sample, for load testing.
 *
 *   pnpm gen:csv --rows 30000 --out samples/large-30k.csv [--seed 42]
 *
 * Realism knobs (rates are per row, deterministic for a given seed):
 * - Companies are cloned from the sample's company profiles with numbered variants, about one company per
 *   3 leads, with a skewed (Zipf-like) lead count per company — like real prospect lists.
 * - ~15% blank emails, ~1.5% malformed, ~2% duplicates (case/whitespace variants of an earlier email),
 *   ~3% personal mailboxes, ~2% emails at another company's domain, ~1% names with prefixes/emoji,
 *   ~5% company names with legal suffixes / trademark symbols.
 */
import { createReadStream, createWriteStream, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "csv-parse";
import { stringify } from "csv-stringify";

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : def;
}

const ROWS = Number(arg("rows", "30000"));
const OUT = resolve(arg("out", `samples/large-${Math.round(ROWS / 1000)}k.csv`));
const SAMPLE = resolve(arg("sample", "samples/roister_market_research_mixed.csv"));
let seed = Number(arg("seed", "42")) >>> 0;

/** mulberry32: small deterministic PRNG. */
function rand(): number {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const FIRST = [
  "James",
  "Mary",
  "Robert",
  "Patricia",
  "John",
  "Jennifer",
  "Michael",
  "Linda",
  "David",
  "Elizabeth",
  "William",
  "Barbara",
  "Richard",
  "Susan",
  "Joseph",
  "Jessica",
  "Thomas",
  "Sarah",
  "Charles",
  "Karen",
  "Priya",
  "Wei",
  "Ahmed",
  "Sofia",
  "Lucas",
  "Chloé",
  "Mateo",
  "Aisha",
  "Hiro",
  "Olga",
  "Nikhil",
  "Fatima",
  "José",
  "Ana",
  "Liam",
  "Emma",
];
const LAST = [
  "Smith",
  "Johnson",
  "Williams",
  "Brown",
  "Jones",
  "Garcia",
  "Miller",
  "Davis",
  "Rodriguez",
  "Martinez",
  "Hernandez",
  "Lopez",
  "Wilson",
  "Anderson",
  "Thomas",
  "Taylor",
  "Moore",
  "Jackson",
  "Martin",
  "Lee",
  "Patel",
  "Chen",
  "Khan",
  "Müller",
  "O'Brien",
  "Nguyen",
  "Kowalski",
  "Rossi",
  "Silva",
  "Sato",
  "Ivanova",
  "Sharma",
];
const PERSONAL = [
  "gmail.com",
  "yahoo.com",
  "hotmail.com",
  "outlook.com",
  "icloud.com",
  "aol.com",
  "protonmail.com",
];
const PREFIX = ["Dr.", "Mr", "Ms.", "Prof", "Mrs."];
const EMOJI = ["🚀", "✨", "⭐", "🎯"];
const SUFFIX = [", Inc.", " LLC", " Corp", ", Ltd.", " GmbH", "®"];

interface Profile {
  cols: Record<string, string>; // company-level columns from the sample
  sld: string;
  tld: string;
  name: string;
}

async function main(): Promise<void> {
  const parser = createReadStream(SAMPLE).pipe(
    parse({ bom: true, relax_quotes: true, skip_records_with_error: true, record_delimiter: ["\r\n", "\n"] }),
  );
  let headers: string[] = [];
  const templates: Record<string, string>[] = [];
  for await (const rec of parser as AsyncIterable<string[]>) {
    if (!headers.length) {
      headers = rec;
      continue;
    }
    if (rec.length !== headers.length) continue;
    templates.push(Object.fromEntries(headers.map((h, i) => [h, rec[i] ?? ""])));
  }
  const companyCols = headers.filter((h) => h.startsWith("Company"));
  const titles = [...new Set(templates.map((t) => t["Title"]!).filter(Boolean))];
  const people = templates.filter((t) => t["Country"]);

  // Unique company profiles from the sample that have a usable website.
  const seen = new Set<string>();
  const base: Profile[] = [];
  for (const t of templates) {
    const site = (t["Company Website"] ?? "")
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0]!
      .toLowerCase();
    const m = /^([a-z0-9-]+)\.([a-z.]+)$/.exec(site);
    if (!m || seen.has(site) || !t["Company Name"]) continue;
    seen.add(site);
    base.push({
      cols: Object.fromEntries(companyCols.map((c) => [c, t[c] ?? ""])),
      sld: m[1]!,
      tld: m[2]!,
      name: t["Company Name"]!,
    });
  }
  if (!base.length) throw new Error("no company profiles found in the sample");

  const companyCount = Math.max(base.length, Math.round(ROWS / 3));
  const companies: Profile[] = Array.from({ length: companyCount }, (_, i) => {
    const b = base[i % base.length]!;
    const v = Math.floor(i / base.length);
    if (v === 0) return b;
    const name = `${b.name.replace(/[,.]?\s*(Inc|LLC|Corp|Ltd)\.?$/i, "")} ${v + 1}`;
    const domain = `${b.sld}${v + 1}.${b.tld}`;
    return {
      sld: `${b.sld}${v + 1}`,
      tld: b.tld,
      name,
      cols: {
        ...b.cols,
        "Company Name": name,
        "Company Name for Emails": name,
        "Company Website": `https://www.${domain}`,
        "Company LinkedIn": "",
      },
    };
  });
  // Zipf-like company choice: low indices get many leads, the long tail gets one or two.
  const pickCompany = () =>
    companies[Math.min(companyCount - 1, Math.floor(companyCount * Math.pow(rand(), 1.6)))]!;

  mkdirSync(dirname(OUT), { recursive: true });
  const out = stringify({ header: true, columns: headers, record_delimiter: "\r\n", bom: true });
  const file = createWriteStream(OUT);
  out.pipe(file);

  const emails: string[] = [];
  const stats = { blank: 0, malformed: 0, duplicate: 0, personal: 0, mismatch: 0 };
  for (let i = 0; i < ROWS; i++) {
    const co = pickCompany();
    const p = pick(people);
    let first = pick(FIRST);
    const last = pick(LAST);
    const ascii = (s: string) => s.normalize("NFKD").replace(/[^\w]/g, "").toLowerCase();
    let email = `${ascii(first)}.${ascii(last)}${i % 7 === 0 ? i : ""}@${co.sld}.${co.tld}`;
    const r = rand();
    if (r < 0.15) {
      email = "";
      stats.blank++;
    } else if (r < 0.165) {
      email = pick([
        `${ascii(first)}@`,
        `${ascii(first)}.${co.sld}.${co.tld}`,
        `${ascii(first)}@${co.sld}`,
        `${ascii(first)} @${co.sld}.${co.tld}`,
      ]);
      stats.malformed++;
    } else if (r < 0.185 && emails.length) {
      const prev = pick(emails);
      email = rand() < 0.5 ? prev.toUpperCase() : ` ${prev} `;
      stats.duplicate++;
    } else if (r < 0.215) {
      email = `${ascii(first)}${ascii(last)}${i}@${pick(PERSONAL)}`;
      stats.personal++;
    } else if (r < 0.235) {
      const other = pickCompany();
      email = `${ascii(first)}.${ascii(last)}${i}@${other.sld}x.${other.tld}`;
      stats.mismatch++;
    }
    if (email.includes("@") && /\.[a-z]+$/.test(email.trim())) emails.push(email.trim().toLowerCase());

    if (rand() < 0.01) first = `${pick(PREFIX)} ${first} ${pick(EMOJI)}`;
    const cols = { ...co.cols };
    if (rand() < 0.05) cols["Company Name"] = `${co.name}${pick(SUFFIX)}`;
    const row: Record<string, string> = {
      ...p,
      ...cols,
      "First Name": first,
      "Last Name": last,
      "Full Name": `${first} ${last}`,
      Title: pick(titles),
      Organization: cols["Company Name"] ?? "",
      Email: email,
      LinkedIn: "",
      "Mobile Phone": "",
      "AI Ark People ID": `gen-${i}`,
    };
    if (!out.write(headers.map((h) => row[h] ?? ""))) await new Promise((r) => out.once("drain", r));
  }
  out.end();
  await new Promise<void>((r) => file.on("finish", () => r()));
  console.log(`wrote ${ROWS} rows (${companyCount} companies) to ${OUT}`);
  console.log(`injected: ${JSON.stringify(stats)}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
