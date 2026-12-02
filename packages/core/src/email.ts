/**
 * Email normalisation and syntactic validation (no DNS/MX: too slow, out of scope).
 */

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const WRAPPERS = /^[\s<"'`]+|[\s>"'`]+$/g;

/** trim + lowercase + strip surrounding `<>`/quotes, `mailto:` and zero-width characters. */
export function normalizeEmail(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  let s = String(raw).normalize("NFKC").replace(ZERO_WIDTH, "");
  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(WRAPPERS, "").replace(/^mailto:/i, "");
  }
  return s.toLowerCase();
}

const LOCAL_CHARS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD = /^[a-z]{2,63}$/;

/** RFC-5322-lite validator per spec §8.3. Expects a normalised (lowercased) address. */
export function isValidEmail(email: string): boolean {
  if (!email || email.length > 254) return false;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@")) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length < 1 || local.length > 64) return false;
  if (!LOCAL_CHARS.test(local)) return false;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (domain.length < 3 || domain.length > 253) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const l of labels) if (!LABEL.test(l)) return false;
  const tld = labels[labels.length - 1] ?? "";
  return TLD.test(tld);
}

export function emailDomainOf(normalized: string): string | null {
  const at = normalized.lastIndexOf("@");
  if (at < 0) return null;
  const d = normalized.slice(at + 1).trim();
  return d || null;
}

export type EmailStatus = "ok" | "blank_email" | "malformed_email";

export interface EmailClassification {
  norm: string;
  domain: string | null;
  status: EmailStatus;
}

export function classifyEmail(raw: string | null | undefined): EmailClassification {
  const norm = normalizeEmail(raw);
  if (!norm) return { norm: "", domain: null, status: "blank_email" };
  if (!isValidEmail(norm)) return { norm, domain: emailDomainOf(norm), status: "malformed_email" };
  return { norm, domain: emailDomainOf(norm), status: "ok" };
}
