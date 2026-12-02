import { parse } from "tldts";

/**
 * Public mailbox providers, exactly as listed in the assignment spec (§7 "Personal Email Addresses").
 */
export const PERSONAL_EMAIL_DOMAINS: readonly string[] = Object.freeze([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "protonmail.com",
  "proton.me",
]);
const PERSONAL_SET = new Set(PERSONAL_EMAIL_DOMAINS);

export function isPersonalEmailDomain(domain: string | null | undefined): boolean {
  return !!domain && PERSONAL_SET.has(domain.toLowerCase());
}

/**
 * Hosts that are not a company's own domain (link-in-bio, social, site builders, directories).
 * A website on one of these gives no usable company domain.
 */
export const UNUSABLE_WEBSITE_HOSTS: readonly string[] = Object.freeze([
  "linktr.ee",
  "linktree.com",
  "linkedin.com",
  "lnkd.in",
  "facebook.com",
  "fb.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "youtube.com",
  "tiktok.com",
  "bit.ly",
  "beacons.ai",
  "carrd.co",
  "about.me",
  "linkin.bio",
  "wixsite.com",
  "wordpress.com",
  "blogspot.com",
  "squarespace.com",
  "godaddysites.com",
  "business.site",
  "sites.google.com",
  "google.com",
  "crunchbase.com",
  "yelp.com",
  "github.io",
  "medium.com",
]);
const UNUSABLE_SET = new Set(UNUSABLE_WEBSITE_HOSTS);

export interface ParsedHost {
  hostname: string;
  domain: string;
  sld: string;
  suffix: string;
  subdomain: string;
}

/** Parse a URL/host/email-domain into registrable parts. Returns null for IPs and junk. */
export function parseHost(input: string | null | undefined): ParsedHost | null {
  if (!input) return null;
  let s = String(input).trim().toLowerCase();
  if (!s) return null;
  if (s.includes("@") && !s.includes("/")) s = s.slice(s.lastIndexOf("@") + 1);
  const p = parse(s);
  if (p.isIp || !p.domain || !p.domainWithoutSuffix || !p.hostname) return null;
  return {
    hostname: p.hostname,
    domain: p.domain,
    sld: p.domainWithoutSuffix,
    suffix: p.publicSuffix ?? "",
    subdomain: p.subdomain ?? "",
  };
}

export function registrableDomain(input: string | null | undefined): string | null {
  return parseHost(input)?.domain ?? null;
}

export function isUnusableWebsiteHost(host: ParsedHost): boolean {
  return UNUSABLE_SET.has(host.domain) || UNUSABLE_SET.has(host.hostname);
}

/** Company domain from the website column: registrable domain, or null if missing/unusable. */
export function companyDomainFromWebsite(website: string | null | undefined): string | null {
  const h = parseHost(website);
  if (!h || isUnusableWebsiteHost(h)) return null;
  return h.domain;
}

export type PersonalEmailCheck = "pass" | "fail" | "exception_keep";

/**
 * Personal email rule: drop public mailbox providers unless the company's own domain *is* that provider
 * (e.g. jamie@gmail.com working at Gmail, website gmail.com).
 */
export function checkPersonalEmail(
  emailDomain: string | null | undefined,
  companyDomain: string | null | undefined,
): PersonalEmailCheck {
  if (!isPersonalEmailDomain(emailDomain)) return "pass";
  const emailReg = registrableDomain(emailDomain) ?? emailDomain;
  const compReg = registrableDomain(companyDomain);
  if (compReg && emailReg && compReg === emailReg) return "exception_keep";
  return "fail";
}

/** Stable key used to deduplicate companies across leads. */
export function companyKeyFor(args: {
  companyDomain: string | null;
  emailDomain: string | null;
  companyName: string | null | undefined;
}): string {
  if (args.companyDomain) return args.companyDomain;
  if (args.emailDomain && !isPersonalEmailDomain(args.emailDomain)) {
    const reg = registrableDomain(args.emailDomain);
    if (reg) return reg;
  }
  const n = (args.companyName ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return `name:${n || "unknown"}`;
}
