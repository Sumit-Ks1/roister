import type { IcpJson } from "./icp";
import type { CompanyPayload } from "./payload";
import { templateCompanyInstructions, templateTitleInstructions } from "./prompts";

/**
 * Deterministic keyword heuristic standing in for an LLM (LLM_MOCK=true): used by tests, load tests and
 * local development without API keys. Generic: derives its keywords from whatever ICP it is given.
 */

export type LlmTaskKind =
  "company_fit" | "title_fit" | "domain_check" | "icp_normalize" | "prompt_company" | "prompt_title";

const GENERIC = new Set(
  "and the for with from that this into firms firm companies company offering offer services service professional solutions solution business businesses provider providers based other more their them they help helps".split(
    " ",
  ),
);

const words = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/&/g, " ")
    .split(/[^a-z0-9]+/)
    .map((w) => w.replace(/(ies)$/, "y").replace(/s$/, ""))
    .filter((w) => w.length >= 4 && !GENERIC.has(w) && !GENERIC.has(`${w}s`));

function segmentKeywords(icp: IcpJson): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  for (const s of icp.segments)
    m.set(s.name, new Set(words([s.name, s.industry, s.niche, s.sub_niche, s.description].join(" "))));
  return m;
}

export function mockCompanyFit(items: CompanyPayload[], icp: IcpJson): string {
  const segs = segmentKeywords(icp);
  const results = items.map((c) => {
    if (c.size_check === "out_of_range" || c.location_check === "out_of_target")
      return {
        id: c.id,
        fit: "no_fit",
        confidence: 0.9,
        segment: null,
        reason: "Firmographics outside target",
      };
    const industry = new Set(words(`${c.industry ?? ""} ${c.industry_tags ?? ""}`));
    const body = new Set(words(`${c.description ?? c.seo_description ?? ""} ${c.products ?? ""}`));
    if (industry.size === 0 && body.size === 0)
      return { id: c.id, fit: "no_fit", confidence: 0.6, segment: null, reason: "insufficient company data" };
    let best: { name: string; score: number } = { name: "", score: 0 };
    for (const [name, kw] of segs) {
      let score = 0;
      for (const k of kw) score += (industry.has(k) ? 2 : 0) + (body.has(k) ? 1 : 0);
      if (score > best.score) best = { name, score };
    }
    const fit = best.score >= 3;
    return {
      id: c.id,
      fit: fit ? "fit" : "no_fit",
      confidence: fit ? 0.7 : 0.6,
      segment: fit ? best.name : null,
      reason: fit
        ? `Mock: keyword overlap ${best.score} with ${best.name}`
        : "Mock: core business does not match segment",
    };
  });
  return JSON.stringify({ results });
}

const EXCLUDE = /\b(assistant|intern|student|advisor|adviser|former|ex-|coordinator|trainee)\b/i;

export function mockTitleFit(items: { id: string; title: string }[], icp: IcpJson): string {
  const targets: { tier: "primary" | "secondary"; kw: string[] }[] = [];
  for (const s of icp.segments) {
    for (const t of s.primary_titles) targets.push({ tier: "primary", kw: titleWords(t) });
    for (const t of s.secondary_titles) targets.push({ tier: "secondary", kw: titleWords(t) });
  }
  const results = items.map((it) => {
    const tw = new Set(titleWords(it.title));
    const hit = EXCLUDE.test(it.title)
      ? undefined
      : targets.find((t) => t.kw.length > 0 && t.kw.every((k) => tw.has(k)));
    return hit
      ? { id: it.id, fit: "fit", tier: hit.tier, confidence: 0.75, reason: `Mock: matches ${hit.tier} title` }
      : { id: it.id, fit: "no_fit", tier: "none", confidence: 0.7, reason: "Mock: not a target function" };
  });
  return JSON.stringify({ results });
}

function titleWords(t: string): string[] {
  const abbr: Record<string, string[]> = {
    cmo: ["chief", "marketing", "officer"],
    vp: ["vice", "president"],
    dir: ["director"],
    mgr: ["manager"],
  };
  return t
    .toLowerCase()
    .replace(/&/g, " ")
    .split(/[^a-z]+/)
    .flatMap((w) => abbr[w] ?? [w])
    .filter((w) => w.length > 2 && !["the", "and", "for"].includes(w));
}

export function mockRespond(kind: LlmTaskKind, items: unknown[], icp: IcpJson | null): string {
  const ctx: IcpJson = icp ?? {
    organization: "",
    seller_offering: "",
    seller_domain: "",
    best_fit_segments: [],
    segments: [],
  };
  switch (kind) {
    case "company_fit":
      return mockCompanyFit(items as CompanyPayload[], ctx);
    case "title_fit":
      return mockTitleFit(items as { id: string; title: string }[], ctx);
    case "domain_check":
      return JSON.stringify({
        results: (items as { id: string }[]).map((i) => ({
          id: i.id,
          match: false,
          reason: "Mock: no evidence",
        })),
      });
    case "icp_normalize":
      return "{}";
    case "prompt_company":
      return templateCompanyInstructions(ctx);
    case "prompt_title":
      return templateTitleInstructions(ctx);
  }
}
