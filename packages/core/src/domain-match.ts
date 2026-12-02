import { parseHost, isUnusableWebsiteHost, type ParsedHost } from "./domain";
import { acronymOf, cleanCompanyName } from "./names";

export type DomainTier = "match" | "variant_match" | "ambiguous" | "mismatch";

export interface DomainMatchInput {
  /** Email domain (part after @). */
  emailDomain: string | null | undefined;
  /** Raw company website value (URL or host). */
  website: string | null | undefined;
  /** Raw company name (cleaned internally). */
  companyName?: string | null;
  /** "Company Name for Emails" column, if any. */
  companyNameForEmails?: string | null;
}

export interface DomainMatchResult {
  tier: DomainTier;
  reason: string;
}

/** Subdomains that do not indicate a different brand. */
const NEUTRAL_SUBDOMAINS = new Set([
  "",
  "www",
  "www2",
  "go",
  "en",
  "m",
  "web",
  "site",
  "home",
  "info",
  "us",
  "uk",
]);

const compact = (s: string | null | undefined): string =>
  (s ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

function parentheticalAcronyms(name: string): string[] {
  const out: string[] = [];
  for (const m of name.matchAll(/\(([^()]{2,12})\)/g)) {
    const inner = (m[1] ?? "").trim();
    if (/^[A-Za-z0-9&]{2,8}$/.test(inner)) out.push(compact(inner));
  }
  return out;
}

/** Strong-name-variant check between two SLD-like strings (hyphens removed). */
function strongVariant(a: string, b: string): string | null {
  if (!a || !b) return null;
  if (a === b) return "same name";
  const shorter = Math.min(a.length, b.length);
  const cp = commonPrefix(a, b);
  if (cp >= 6 && cp >= 0.6 * shorter) return `shared prefix "${a.slice(0, cp)}"`;
  if (a.length >= 5 && b.includes(a)) return `"${a}" contained in "${b}"`;
  if (b.length >= 5 && a.includes(b)) return `"${b}" contained in "${a}"`;
  return null;
}

/**
 * Tiered email-domain ↔ company check (build prompt §8.7.2):
 *  T1 exact registrable domain · T2 same SLD, other TLD · T3 strong name variant ·
 *  T4 ambiguous with partial evidence (LLM adjudication) · otherwise mismatch.
 */
export function matchEmailDomain(input: DomainMatchInput): DomainMatchResult {
  const email = parseHost(input.emailDomain);
  if (!email) return { tier: "mismatch", reason: "email domain is not a valid registrable domain" };

  const site: ParsedHost | null = parseHost(input.website);
  const siteUsable = !!site && !isUnusableWebsiteHost(site);
  const companyClean = cleanCompanyName(input.companyName ?? "");
  const eSld = email.sld.replace(/-/g, "");

  if (siteUsable && site) {
    // T1
    if (email.domain === site.domain) return { tier: "match", reason: `exact domain ${site.domain}` };
    // T2
    if (email.sld === site.sld)
      return {
        tier: "variant_match",
        reason: `same name, different TLD (${email.domain} vs ${site.domain})`,
      };
    // T3a: SLD-to-SLD strong variant
    const sSld = site.sld.replace(/-/g, "");
    const sv = strongVariant(eSld, sSld);
    if (sv) return { tier: "variant_match", reason: `domain name variant: ${sv}` };
  }

  // T3b: email SLD vs company identity strings (name, name-for-emails, acronyms).
  const names = [companyClean, input.companyNameForEmails ?? ""].map(compact).filter((n) => n.length > 0);
  for (const n of names) {
    if (n === eSld) return { tier: "variant_match", reason: `email domain equals company name "${n}"` };
    if (n.length >= 5 && eSld.includes(n))
      return { tier: "variant_match", reason: `company name "${n}" contained in email domain` };
    if (eSld.length >= 5 && n.includes(eSld))
      return { tier: "variant_match", reason: `email domain "${eSld}" contained in company name` };
  }
  const acronyms = new Set(
    [acronymOf(companyClean), ...parentheticalAcronyms(input.companyName ?? "")].filter((a) => a.length >= 3),
  );
  for (const acr of acronyms) {
    if (eSld === acr)
      return { tier: "variant_match", reason: `email domain equals company acronym "${acr}"` };
    const siteSld = siteUsable && site ? site.sld.replace(/-/g, "") : "";
    if (eSld.startsWith(acr) && (!siteSld || siteSld.startsWith(acr)))
      return { tier: "variant_match", reason: `email domain starts with company acronym "${acr}"` };
  }

  // T4: partial evidence -> ambiguous.
  const evidence: string[] = [];
  if (!siteUsable)
    evidence.push(site ? `website is not a company domain (${site.domain})` : "no company website");
  if (siteUsable && site) {
    const cp = commonPrefix(eSld, site.sld.replace(/-/g, ""));
    if (cp >= 4) evidence.push(`domains share prefix "${eSld.slice(0, cp)}"`);
    if (!NEUTRAL_SUBDOMAINS.has(site.subdomain)) evidence.push(`website is a subdomain of ${site.domain}`);
  }
  const tokens = companyClean
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4);
  const hit = tokens.find((t) => eSld.includes(t));
  if (hit) evidence.push(`company name token "${hit}" appears in email domain`);

  if (evidence.length > 0) return { tier: "ambiguous", reason: evidence.join("; ") };
  return {
    tier: "mismatch",
    reason: site
      ? `${email.domain} does not match company domain ${site.domain}`
      : `${email.domain} unrelated to company`,
  };
}
