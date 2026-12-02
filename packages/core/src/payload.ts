import { field, type ColumnMap } from "./columns";
import { parseHost } from "./domain";
import {
  checkLocation,
  checkSize,
  parseTargetLocations,
  type LocationCheck,
  type Range,
  type SizeCheck,
} from "./gates";
import type { IcpJson } from "./icp";

/** Compact per-company payload sent to the LLM (token minimisation, build prompt §9.2). */
export interface CompanyPayload {
  id: string;
  name?: string;
  website_domain?: string;
  industry?: string;
  industry_tags?: string;
  products?: string;
  description?: string;
  seo_description?: string;
  employee_bucket?: string;
  employee_count?: string;
  size_check?: SizeCheck;
  hq_country?: string;
  hq_state?: string;
  location_check?: LocationCheck;
  founded?: string;
  revenue_range?: string;
  company_type?: string;
}

const squash = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export interface GateConfig {
  ranges: Range[];
  targets: ReturnType<typeof parseTargetLocations>;
}

export function gateConfigFromIcp(icp: IcpJson): GateConfig {
  return {
    ranges: icp.segments.flatMap((s) =>
      s.headcount_ranges.map((r) => ({ min: r.min, max: r.max ?? Number.POSITIVE_INFINITY })),
    ),
    targets: parseTargetLocations(icp.segments.flatMap((s) => s.target_locations)),
  };
}

export interface GateOutcome {
  result: "pass" | "fail" | "defer";
  reason: string;
  sizeCheck: SizeCheck;
  locationCheck: LocationCheck;
}

/**
 * Gates fail only on clear evidence (out_of_range / out_of_target). With several detailed segments the
 * union of their headcount ranges and locations is used, so a company is only rejected when it is outside all.
 */
export function evaluateGates(
  row: Record<string, unknown>,
  map: ColumnMap,
  cfg: GateConfig,
  enabled: boolean,
): GateOutcome & { payloadFacts: Pick<CompanyPayload, "size_check" | "location_check" | "hq_country"> } {
  const size = checkSize(field(row, map, "companyEmployeeCount"), field(row, map, "companySize"), cfg.ranges);
  const loc = checkLocation(
    field(row, map, "companyCountry"),
    field(row, map, "companyLocation"),
    cfg.targets,
  );
  const facts = {
    size_check: size.result,
    location_check: loc.result,
    hq_country: field(row, map, "companyCountry") || loc.country || undefined,
  };
  if (!enabled)
    return {
      result: "pass",
      reason: "gates disabled",
      sizeCheck: size.result,
      locationCheck: loc.result,
      payloadFacts: facts,
    };
  if (size.result === "out_of_range")
    return {
      result: "fail",
      reason: `Headcount: ${size.detail}`,
      sizeCheck: size.result,
      locationCheck: loc.result,
      payloadFacts: facts,
    };
  if (loc.result === "out_of_target")
    return {
      result: "fail",
      reason: `Location: ${loc.detail}`,
      sizeCheck: size.result,
      locationCheck: loc.result,
      payloadFacts: facts,
    };
  const unknown = size.result === "unknown" || loc.result === "unknown";
  return {
    result: unknown ? "defer" : "pass",
    reason: `${size.detail}; ${loc.detail}`,
    sizeCheck: size.result,
    locationCheck: loc.result,
    payloadFacts: facts,
  };
}

export function buildCompanyPayload(
  id: string,
  row: Record<string, unknown>,
  map: ColumnMap,
  facts: Pick<CompanyPayload, "size_check" | "location_check" | "hq_country">,
): CompanyPayload {
  const f = (k: Parameters<typeof field>[2]): string => field(row, map, k);
  const description = squash(f("companyDescription"), 500);
  const p: CompanyPayload = {
    id,
    name: squash(f("companyName"), 120),
    website_domain: parseHost(f("companyWebsite"))?.hostname?.replace(/^www\./, ""),
    industry: squash(f("companyIndustry"), 80),
    industry_tags: squash(f("companyIndustryTags"), 150),
    products: squash(f("companyProducts"), 250),
    description,
    seo_description: description ? undefined : squash(f("companySeoDescription"), 150),
    employee_bucket: f("companyEmployeeCount"),
    employee_count: f("companySize"),
    size_check: facts.size_check,
    hq_country: facts.hq_country,
    hq_state: f("companyState"),
    location_check: facts.location_check,
    founded: f("companyFoundingYear"),
    revenue_range: f("companyAnnualRevenue"),
    company_type: f("companyType"),
  };
  for (const k of Object.keys(p) as (keyof CompanyPayload)[]) {
    const v = p[k];
    if (v === undefined || v === null || v === "") delete p[k];
  }
  return p;
}
