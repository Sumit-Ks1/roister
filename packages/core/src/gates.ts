/**
 * Deterministic firmographic gates (build prompt §8.5.2). A gate only fails on clear evidence; unknowns
 * pass through to the LLM together with the computed facts.
 */

export interface Range {
  min: number;
  max: number;
}

const num = (s: string): number => Number(s.replace(/[,\s]/g, ""));

/** Parse "51-200", "1,001-5,000", "10001+", "500+", "200" into a range. */
export function parseRange(raw: string | null | undefined): Range | null {
  const s = (raw ?? "")
    .toLowerCase()
    .replace(/employees?/g, "")
    .replace(/[–—]/g, "-")
    .trim();
  if (!s) return null;
  let m = /^(\d[\d,\s]*)\s*-\s*(\d[\d,\s]*)$/.exec(s);
  if (m) {
    const a = num(m[1] ?? "");
    const b = num(m[2] ?? "");
    if (Number.isFinite(a) && Number.isFinite(b)) return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  m = /^(\d[\d,\s]*)\s*\+$/.exec(s) ?? /^(?:over|more than|>)\s*(\d[\d,\s]*)$/.exec(s);
  if (m) return { min: num(m[1] ?? ""), max: Number.POSITIVE_INFINITY };
  m = /^(?:under|less than|<)\s*(\d[\d,\s]*)$/.exec(s);
  if (m) return { min: 0, max: num(m[1] ?? "") };
  m = /^(\d[\d,\s]*)$/.exec(s);
  if (m) {
    const n = num(m[1] ?? "");
    return Number.isFinite(n) ? { min: n, max: n } : null;
  }
  return null;
}

/** Parse ICP headcount strings (possibly comma-separated lists) into ranges. */
export function parseHeadcountRanges(values: readonly string[]): Range[] {
  const out: Range[] = [];
  for (const v of values) {
    // Split on "; ", ", " (comma+space, so "1,001-5,000" survives), "or", "and".
    for (const part of v.split(/;|,\s+|\bor\b|\band\b/)) {
      const r = parseRange(part);
      if (r) out.push(r);
    }
  }
  return out;
}

export function formatRanges(ranges: readonly Range[]): string {
  return ranges.map((r) => (Number.isFinite(r.max) ? `${r.min}-${r.max}` : `${r.min}+`)).join(", ");
}

export type SizeCheck = "in_range" | "out_of_range" | "unknown";

const overlaps = (a: Range, b: Range): boolean => a.min <= b.max && b.min <= a.max;

/**
 * Bucket (e.g. "201-500") and exact count (e.g. 139) often disagree. `in_range` if ANY available signal
 * overlaps the ICP ranges; `out_of_range` only if ALL available signals are outside; else `unknown`.
 */
export function checkSize(
  bucket: string | null | undefined,
  exact: string | number | null | undefined,
  icpRanges: readonly Range[],
): { result: SizeCheck; detail: string } {
  if (icpRanges.length === 0) return { result: "unknown", detail: "ICP has no headcount range" };
  const signals: { label: string; range: Range }[] = [];
  const b = parseRange(bucket ?? "");
  if (b) signals.push({ label: `bucket ${bucket}`, range: b });
  const exactStr = exact === null || exact === undefined ? "" : String(exact).trim();
  if (/^\d[\d,]*$/.test(exactStr)) {
    const n = num(exactStr);
    if (n > 0) signals.push({ label: `count ${n}`, range: { min: n, max: n } });
  }
  const target = formatRanges(icpRanges);
  if (signals.length === 0) return { result: "unknown", detail: `no employee data (target ${target})` };
  const inside = signals.filter((s) => icpRanges.some((r) => overlaps(s.range, r)));
  const desc = signals.map((s) => s.label).join(", ");
  if (inside.length > 0) return { result: "in_range", detail: `${desc} vs target ${target}` };
  return { result: "out_of_range", detail: `${desc} outside target ${target}` };
}

// ------------------------------------------------------------------ regions

export type Region =
  "North America" | "Latin America" | "Europe" | "Middle East" | "Africa" | "Asia" | "Oceania";

const COUNTRY_TABLE: Record<string, { region: Region[]; aliases?: string[] }> = {
  "united states": {
    region: ["North America"],
    aliases: ["us", "usa", "u.s.", "u.s.a.", "united states of america", "america"],
  },
  canada: { region: ["North America"], aliases: ["ca"] },
  mexico: { region: ["North America", "Latin America"], aliases: ["méxico", "mx"] },
  "united kingdom": {
    region: ["Europe"],
    aliases: [
      "uk",
      "u.k.",
      "great britain",
      "britain",
      "england",
      "scotland",
      "wales",
      "northern ireland",
      "gb",
    ],
  },
  ireland: { region: ["Europe"] },
  germany: { region: ["Europe"], aliases: ["deutschland", "de"] },
  france: { region: ["Europe"] },
  spain: { region: ["Europe"], aliases: ["españa"] },
  portugal: { region: ["Europe"] },
  italy: { region: ["Europe"], aliases: ["italia"] },
  netherlands: { region: ["Europe"], aliases: ["the netherlands", "holland"] },
  belgium: { region: ["Europe"] },
  luxembourg: { region: ["Europe"] },
  switzerland: { region: ["Europe"], aliases: ["ch"] },
  austria: { region: ["Europe"] },
  denmark: { region: ["Europe"] },
  sweden: { region: ["Europe"] },
  norway: { region: ["Europe"] },
  finland: { region: ["Europe"] },
  iceland: { region: ["Europe"] },
  poland: { region: ["Europe"] },
  czechia: { region: ["Europe"], aliases: ["czech republic"] },
  slovakia: { region: ["Europe"] },
  hungary: { region: ["Europe"] },
  romania: { region: ["Europe"] },
  bulgaria: { region: ["Europe"] },
  greece: { region: ["Europe"] },
  croatia: { region: ["Europe"] },
  slovenia: { region: ["Europe"] },
  serbia: { region: ["Europe"] },
  "bosnia and herzegovina": { region: ["Europe"] },
  "north macedonia": { region: ["Europe"], aliases: ["macedonia"] },
  albania: { region: ["Europe"] },
  montenegro: { region: ["Europe"] },
  estonia: { region: ["Europe"] },
  latvia: { region: ["Europe"] },
  lithuania: { region: ["Europe"] },
  malta: { region: ["Europe"] },
  cyprus: { region: ["Europe"] },
  ukraine: { region: ["Europe"] },
  moldova: { region: ["Europe"] },
  belarus: { region: ["Europe"] },
  russia: { region: ["Europe", "Asia"], aliases: ["russian federation"] },
  turkey: { region: ["Europe", "Middle East"], aliases: ["türkiye", "turkiye"] },
  liechtenstein: { region: ["Europe"] },
  monaco: { region: ["Europe"] },
  andorra: { region: ["Europe"] },
  "san marino": { region: ["Europe"] },
  israel: { region: ["Middle East"] },
  "united arab emirates": { region: ["Middle East"], aliases: ["uae", "u.a.e."] },
  "saudi arabia": { region: ["Middle East"], aliases: ["ksa"] },
  qatar: { region: ["Middle East"] },
  kuwait: { region: ["Middle East"] },
  bahrain: { region: ["Middle East"] },
  oman: { region: ["Middle East"] },
  jordan: { region: ["Middle East"] },
  lebanon: { region: ["Middle East"] },
  egypt: { region: ["Africa", "Middle East"] },
  "south africa": { region: ["Africa"] },
  nigeria: { region: ["Africa"] },
  kenya: { region: ["Africa"] },
  morocco: { region: ["Africa"] },
  ghana: { region: ["Africa"] },
  ethiopia: { region: ["Africa"] },
  india: { region: ["Asia"] },
  pakistan: { region: ["Asia"] },
  bangladesh: { region: ["Asia"] },
  "sri lanka": { region: ["Asia"] },
  nepal: { region: ["Asia"] },
  china: { region: ["Asia"] },
  "hong kong": { region: ["Asia"] },
  taiwan: { region: ["Asia"] },
  japan: { region: ["Asia"] },
  "south korea": { region: ["Asia"], aliases: ["korea", "republic of korea"] },
  singapore: { region: ["Asia"] },
  malaysia: { region: ["Asia"] },
  indonesia: { region: ["Asia"] },
  philippines: { region: ["Asia"] },
  thailand: { region: ["Asia"] },
  vietnam: { region: ["Asia"], aliases: ["viet nam"] },
  australia: { region: ["Oceania"] },
  "new zealand": { region: ["Oceania"] },
  brazil: { region: ["Latin America"], aliases: ["brasil"] },
  argentina: { region: ["Latin America"] },
  chile: { region: ["Latin America"] },
  colombia: { region: ["Latin America"] },
  peru: { region: ["Latin America"] },
  uruguay: { region: ["Latin America"] },
  paraguay: { region: ["Latin America"] },
  bolivia: { region: ["Latin America"] },
  ecuador: { region: ["Latin America"] },
  venezuela: { region: ["Latin America"] },
  "costa rica": { region: ["Latin America"] },
  panama: { region: ["Latin America"] },
  guatemala: { region: ["Latin America"] },
  honduras: { region: ["Latin America"] },
  "el salvador": { region: ["Latin America"] },
  nicaragua: { region: ["Latin America"] },
  "dominican republic": { region: ["Latin America"] },
  "puerto rico": { region: ["North America", "Latin America"] },
};

const COUNTRY_LOOKUP = new Map<string, string>();
for (const [name, v] of Object.entries(COUNTRY_TABLE)) {
  COUNTRY_LOOKUP.set(name, name);
  for (const a of v.aliases ?? []) COUNTRY_LOOKUP.set(a, name);
}

const key = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** Canonical lowercase country name, or null if unknown. */
export function canonicalCountry(raw: string | null | undefined): string | null {
  const k = key(raw ?? "");
  if (!k) return null;
  return COUNTRY_LOOKUP.get(k) ?? COUNTRY_LOOKUP.get(k.replace(/\./g, "")) ?? null;
}

export function regionsOf(country: string | null): Region[] {
  return country ? (COUNTRY_TABLE[country]?.region ?? []) : [];
}

/** Country from "street, city, state, Country, zip" style location strings. */
export function countryFromLocation(location: string | null | undefined): string | null {
  const parts = (location ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !/^[\d\s-]+$/.test(p));
  for (let i = parts.length - 1; i >= Math.max(0, parts.length - 3); i--) {
    const c = canonicalCountry(parts[i]);
    if (c) return c;
  }
  return null;
}

const REGION_ALIASES: Record<string, Region[]> = {
  "north america": ["North America"],
  "northern america": ["North America"],
  americas: ["North America", "Latin America"],
  "latin america": ["Latin America"],
  latam: ["Latin America"],
  "south america": ["Latin America"],
  "central america": ["Latin America"],
  europe: ["Europe"],
  eu: ["Europe"],
  "western europe": ["Europe"],
  "eastern europe": ["Europe"],
  "northern europe": ["Europe"],
  "southern europe": ["Europe"],
  nordics: ["Europe"],
  dach: ["Europe"],
  benelux: ["Europe"],
  emea: ["Europe", "Middle East", "Africa"],
  "middle east": ["Middle East"],
  mena: ["Middle East", "Africa"],
  gcc: ["Middle East"],
  africa: ["Africa"],
  asia: ["Asia"],
  apac: ["Asia", "Oceania"],
  "asia pacific": ["Asia", "Oceania"],
  "asia-pacific": ["Asia", "Oceania"],
  "south asia": ["Asia"],
  "southeast asia": ["Asia"],
  oceania: ["Oceania"],
  anz: ["Oceania"],
};

export interface TargetLocations {
  global: boolean;
  regions: Set<Region>;
  countries: Set<string>;
}

export function parseTargetLocations(values: readonly string[]): TargetLocations {
  const t: TargetLocations = { global: false, regions: new Set(), countries: new Set() };
  for (const v of values) {
    for (const raw of v.split(/[,;/]|\band\b|&/)) {
      const k = key(raw).replace(/^the /, "");
      if (!k) continue;
      if (/^(global|globally|worldwide|world ?wide|international|anywhere|any|all regions|all)$/.test(k)) {
        t.global = true;
        continue;
      }
      const r = REGION_ALIASES[k];
      if (r) {
        r.forEach((x) => t.regions.add(x));
        continue;
      }
      const c = canonicalCountry(k);
      if (c) t.countries.add(c);
    }
  }
  return t;
}

export type LocationCheck = "in_target" | "out_of_target" | "unknown";

export function checkLocation(
  companyCountry: string | null | undefined,
  companyLocation: string | null | undefined,
  targets: TargetLocations,
): { result: LocationCheck; detail: string; country: string | null } {
  const country = canonicalCountry(companyCountry) ?? countryFromLocation(companyLocation);
  if (targets.global || (targets.regions.size === 0 && targets.countries.size === 0))
    return { result: "unknown", detail: "ICP has no location restriction", country };
  if (!country) return { result: "unknown", detail: "company country unknown", country };
  const regions = regionsOf(country);
  const targetDesc = [...targets.regions, ...targets.countries].join(", ");
  if (targets.countries.has(country) || regions.some((r) => targets.regions.has(r)))
    return { result: "in_target", detail: `${country} is in target (${targetDesc})`, country };
  return { result: "out_of_target", detail: `${country} is outside target (${targetDesc})`, country };
}
