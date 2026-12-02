/**
 * CSV/formula-injection protection for exported cells (OWASP): prefix a single quote to cells that a
 * spreadsheet would interpret as a formula. Plain numbers and phone numbers starting with +/- are kept.
 */
const PLAIN_NUMBER_OR_PHONE = /^[+-]?[\d\s().-]+$/;

export function csvSafeCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = typeof value === "string" ? value : String(value);
  if (!s) return s;
  const c = s[0];
  if (c === "=" || c === "@" || c === "\t" || c === "\r") return `'${s}`;
  if ((c === "+" || c === "-") && !PLAIN_NUMBER_OR_PHONE.test(s)) return `'${s}`;
  return s;
}
