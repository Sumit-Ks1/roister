import { z } from "zod";

/** Tolerant JSON extraction: strips code fences / prose, returns the first balanced JSON object. */
export function extractJson(text: string): unknown {
  const t = (text ?? "").trim();
  try {
    return JSON.parse(t);
  } catch {
    /* fall through */
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      /* fall through */
    }
  }
  const start = t.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(t.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const conf = z.coerce.number().min(0).max(1).catch(0.5);
const fitEnum = z.preprocess(
  (v) =>
    typeof v === "string"
      ? v
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "_")
      : v,
  z.enum(["fit", "no_fit"]),
);

export const CompanyResultSchema = z.object({
  id: z.coerce.string(),
  fit: fitEnum,
  confidence: conf,
  segment: z.string().nullable().optional().catch(null),
  reason: z.string().catch(""),
});
export type CompanyResult = z.infer<typeof CompanyResultSchema>;

export const TitleResultSchema = z.object({
  id: z.coerce.string(),
  fit: fitEnum,
  tier: z
    .preprocess(
      (v) => (typeof v === "string" ? v.trim().toLowerCase() : v),
      z.enum(["primary", "secondary", "none"]),
    )
    .catch("none"),
  confidence: conf,
  reason: z.string().catch(""),
});
export type TitleResult = z.infer<typeof TitleResultSchema>;

export const DomainResultSchema = z.object({
  id: z.coerce.string(),
  match: z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean()),
  reason: z.string().catch(""),
});
export type DomainResult = z.infer<typeof DomainResultSchema>;

export interface ParsedResults<T> {
  valid: Map<string, T>;
  missing: string[];
  invalid: number;
}

/**
 * Validate each result independently so a single bad item does not discard the batch. Ids not requested
 * are ignored; requested ids without a valid result are reported as missing.
 */
export function parseResults<T extends { id: string }>(
  text: string,
  ids: readonly string[],
  schema: z.ZodType<T>,
): ParsedResults<T> {
  const json = extractJson(text) as { results?: unknown } | unknown[] | null;
  const arr: unknown[] = Array.isArray(json)
    ? json
    : json && typeof json === "object" && Array.isArray((json as { results?: unknown }).results)
      ? ((json as { results: unknown[] }).results ?? [])
      : [];
  const wanted = new Set(ids);
  const valid = new Map<string, T>();
  let invalid = 0;
  for (const item of arr) {
    const r = schema.safeParse(item);
    if (!r.success) {
      invalid++;
      continue;
    }
    if (wanted.has(r.data.id) && !valid.has(r.data.id)) valid.set(r.data.id, r.data);
  }
  return { valid, missing: ids.filter((id) => !valid.has(id)), invalid };
}

export const truncateWords = (s: string, n: number): string => {
  const w = s.trim().split(/\s+/);
  return w.length <= n ? s.trim() : `${w.slice(0, n).join(" ")}…`;
};
