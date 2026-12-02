import { z } from "zod";

/** Normalised ICP used by gates, prompt generation and the UI (build prompt §8.4.3). */
export const RangeSchema = z.object({
  min: z.number().nonnegative(),
  max: z.number().nonnegative().nullable(), // null = open-ended ("500+")
});

export const SegmentSchema = z.object({
  name: z.string().default(""),
  description: z.string().default(""),
  industry: z.string().default(""),
  niche: z.string().default(""),
  sub_niche: z.string().default(""),
  pains: z.array(z.string()).default([]),
  solutions: z.string().default(""),
  value_prop: z.string().default(""),
  headcount_ranges: z.array(RangeSchema).default([]),
  target_locations: z.array(z.string()).default([]),
  primary_titles: z.array(z.string()).default([]),
  secondary_titles: z.array(z.string()).default([]),
  positive_signals: z.array(z.string()).default([]),
  negative_signals: z.array(z.string()).default([]),
  disqualifying_signals: z.array(z.string()).default([]),
});

export const IcpJsonSchema = z.object({
  organization: z.string().default(""),
  seller_offering: z.string().default(""),
  seller_domain: z.string().default(""),
  best_fit_segments: z.array(z.string()).default([]),
  segments: z.array(SegmentSchema).default([]),
});

export type IcpSegment = z.infer<typeof SegmentSchema>;
export type IcpJson = z.infer<typeof IcpJsonSchema>;

const ORG_LABELS = [
  "ORGANIZATION",
  "ICP VERSION",
  "COMPANY",
  "DOMAIN",
  "COMPANY DESCRIPTION",
  "LEAD MAGNET",
  "BEST-FIT SEGMENTS",
] as const;
const SEGMENT_LABELS = [
  "DESCRIPTION",
  "INDUSTRY",
  "NICHE",
  "SUB-NICHE",
  "PAINS",
  "SOLUTIONS",
  "VALUE PROP",
  "HEADCOUNT",
  "TARGET LOCATION",
  "PRIMARY BUYER TITLES",
  "SECONDARY BUYER TITLES",
  "POSITIVE FIT SIGNALS",
  "NEGATIVE FIT SIGNALS",
  "DISQUALIFYING SIGNALS",
] as const;
type SegLabel = (typeof SEGMENT_LABELS)[number];

const LABEL_ALIASES: Record<string, string> = {
  "BEST FIT SEGMENTS": "BEST-FIT SEGMENTS",
  "SUB NICHE": "SUB-NICHE",
  SUBNICHE: "SUB-NICHE",
  "VALUE PROPOSITION": "VALUE PROP",
  "TARGET LOCATIONS": "TARGET LOCATION",
  LOCATIONS: "TARGET LOCATION",
  "EMPLOYEE COUNT": "HEADCOUNT",
  "COMPANY SIZE": "HEADCOUNT",
  "PRIMARY TITLES": "PRIMARY BUYER TITLES",
  "SECONDARY TITLES": "SECONDARY BUYER TITLES",
  "POSITIVE SIGNALS": "POSITIVE FIT SIGNALS",
  "NEGATIVE SIGNALS": "NEGATIVE FIT SIGNALS",
  DISQUALIFIERS: "DISQUALIFYING SIGNALS",
};

const ALL_LABELS = new Set<string>([...ORG_LABELS, ...SEGMENT_LABELS]);
const SEG_SET = new Set<string>(SEGMENT_LABELS);

const NOISE = [
  /powered by\s+\S+/i,
  /·\s*icp\s*v\d+/i,
  /·\s*version\s*\d+/i,
  /^ideal customer profile/i,
  /^(icp summary|firmographics|decision makers|technographics|buyer personas?)$/i,
  /^page \d+( of \d+)?$/i,
];

function labelOf(line: string): string | null {
  const t = line.replace(/[:：]\s*$/, "").trim();
  if (!t || t !== t.toUpperCase() || !/[A-Z]/.test(t)) return null;
  const norm = t.replace(/\s+/g, " ");
  if (ALL_LABELS.has(norm)) return norm;
  return LABEL_ALIASES[norm] ?? null;
}

const stripBullet = (s: string): string => s.replace(/^[\s●•▪◦‣∙·\-*–]+/, "").trim();

/** Join wrapped lines into items: a line starting lowercase continues the previous item. */
function toItems(lines: string[]): string[] {
  const items: string[] = [];
  for (const raw of lines) {
    const bulleted = /^[\s●•▪◦‣∙*–-]/.test(raw);
    const l = stripBullet(raw);
    if (!l) continue;
    const prev = items[items.length - 1];
    if (
      prev !== undefined &&
      !bulleted &&
      (/^[a-z(&]/.test(l) || /[,&]$/.test(prev) || /\b(and|or|of|the|to)$/i.test(prev))
    )
      items[items.length - 1] = `${prev} ${l}`;
    else items.push(l);
  }
  return items;
}

const joinText = (lines: string[]): string =>
  lines.map(stripBullet).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();

const splitList = (lines: string[]): string[] =>
  joinText(lines)
    .split(/\s*[,;]\s*|\s+\|\s+/)
    .map((s) => s.trim().replace(/\.$/, ""))
    .filter(Boolean);

export interface ParsedIcp {
  icp: IcpJson;
  /** Which labelled fields the deterministic parser found (used for merge precedence). */
  found: string[];
}

/** Deterministic parser for the roister ICP template's labelled fields. */
export function parseIcpText(text: string): ParsedIcp {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l && !NOISE.some((re) => re.test(l)));

  const segmentNames: string[] = [];
  const org: Record<string, string[]> = {};
  const segs: Record<string, string[]>[] = [];
  let current: { scope: "org" | "seg"; label: string } | null = null;

  for (const line of lines) {
    const seg = /^segment\s*[:：-]\s*(.+)$/i.exec(line);
    if (seg?.[1]) {
      segmentNames.push(seg[1].trim());
      current = null;
      continue;
    }
    const label = labelOf(line);
    if (label) {
      if (SEG_SET.has(label)) {
        let s = segs[segs.length - 1];
        if (!s || s[label]) {
          s = {};
          segs.push(s);
        }
        s[label] = [];
        current = { scope: "seg", label };
      } else {
        org[label] = [];
        current = { scope: "org", label };
      }
      continue;
    }
    if (!current) continue;
    const bucket = current.scope === "org" ? org[current.label] : segs[segs.length - 1]?.[current.label];
    bucket?.push(line);
  }

  const found: string[] = [];
  const take = (rec: Record<string, string[]>, l: string): string[] => {
    const v = rec[l];
    if (v && v.length) found.push(l);
    return v ?? [];
  };

  const bestFit = splitList(take(org, "BEST-FIT SEGMENTS"));
  const segments: IcpSegment[] = segs.map((s, i) => {
    const g = (l: SegLabel): string[] => take(s, l);
    const headcount = splitList(g("HEADCOUNT"));
    return {
      name: segmentNames[i] ?? (segs.length === 1 && bestFit[0] ? bestFit[0] : `Segment ${i + 1}`),
      description: joinText(g("DESCRIPTION")),
      industry: joinText(g("INDUSTRY")),
      niche: joinText(g("NICHE")),
      sub_niche: joinText(g("SUB-NICHE")),
      pains: toItems(g("PAINS")),
      solutions: joinText(g("SOLUTIONS")),
      value_prop: joinText(g("VALUE PROP")),
      headcount_ranges: headcount.flatMap(parseRangeItem),
      target_locations: splitList(g("TARGET LOCATION")),
      primary_titles: splitList(g("PRIMARY BUYER TITLES")),
      secondary_titles: splitList(g("SECONDARY BUYER TITLES")),
      positive_signals: toItems(g("POSITIVE FIT SIGNALS")),
      negative_signals: toItems(g("NEGATIVE FIT SIGNALS")),
      disqualifying_signals: toItems(g("DISQUALIFYING SIGNALS")),
    };
  });

  const icp: IcpJson = {
    organization: joinText(take(org, "ORGANIZATION")),
    seller_offering: [joinText(take(org, "COMPANY")), joinText(take(org, "COMPANY DESCRIPTION"))]
      .filter(Boolean)
      .join(": "),
    seller_domain: joinText(take(org, "DOMAIN")),
    best_fit_segments: bestFit,
    segments,
  };
  return { icp, found };
}

function parseRangeItem(s: string): { min: number; max: number | null }[] {
  const t = s
    .replace(/[–—]/g, "-")
    .replace(/employees?/i, "")
    .trim();
  let m = /^(\d[\d,]*)\s*-\s*(\d[\d,]*)$/.exec(t);
  if (m)
    return [{ min: Number((m[1] ?? "").replace(/,/g, "")), max: Number((m[2] ?? "").replace(/,/g, "")) }];
  m = /^(\d[\d,]*)\s*\+$/.exec(t);
  if (m) return [{ min: Number((m[1] ?? "").replace(/,/g, "")), max: null }];
  return [];
}

const nonEmpty = (v: unknown): boolean =>
  Array.isArray(v)
    ? v.length > 0
    : typeof v === "string"
      ? v.trim().length > 0
      : v !== null && v !== undefined;

/**
 * Merge rule: values the deterministic parser found win over the LLM for labelled fields; the LLM fills gaps
 * (and may add segments the parser missed).
 */
export function mergeIcp(parsed: IcpJson, llm: IcpJson | null): IcpJson {
  if (!llm) return parsed;
  const pick = <T>(a: T, b: T): T => (nonEmpty(a) ? a : b);
  const segCount = Math.max(parsed.segments.length, llm.segments.length);
  const segments: IcpSegment[] = [];
  for (let i = 0; i < segCount; i++) {
    const p = parsed.segments[i];
    const l = llm.segments[i];
    if (!p) {
      if (l) segments.push(l);
      continue;
    }
    if (!l) {
      segments.push(p);
      continue;
    }
    const out = { ...p };
    for (const k of Object.keys(p) as (keyof IcpSegment)[]) {
      (out as Record<string, unknown>)[k] = pick(p[k], l[k]);
    }
    if (/^Segment \d+$/.test(p.name) && l.name) out.name = l.name;
    segments.push(out);
  }
  return {
    organization: pick(parsed.organization, llm.organization),
    seller_offering: pick(parsed.seller_offering, llm.seller_offering),
    seller_domain: pick(parsed.seller_domain, llm.seller_domain),
    best_fit_segments: pick(parsed.best_fit_segments, llm.best_fit_segments),
    segments,
  };
}

/** All primary/secondary titles across segments, deduplicated, with tiers. */
export function icpTitles(icp: IcpJson): { title: string; tier: "primary" | "secondary" }[] {
  const seen = new Map<string, "primary" | "secondary">();
  for (const s of icp.segments) {
    for (const t of s.primary_titles) seen.set(t, "primary");
    for (const t of s.secondary_titles) if (!seen.has(t)) seen.set(t, "secondary");
  }
  return [...seen].map(([title, tier]) => ({ title, tier }));
}

export function icpIsUsable(icp: IcpJson): boolean {
  return icp.segments.some(
    (s) => s.description || s.industry || s.niche || s.primary_titles.length || s.secondary_titles.length,
  );
}
