/**
 * Title normalisation used as the dedupe key for title fit. The original title is kept for display and
 * is what the LLM sees; the normalised key only groups equivalent strings.
 */

const ROLE_WORDS =
  /\b(manager|mgr|director|head|vp|vice|president|chief|officer|lead|leader|cmo|ceo|cto|cfo|coo|cro|cso|founder|co-?founder|owner|partner|principal|executive|engineer|specialist|consultant|analyst|coordinator|assistant|associate|representative|rep|advisor|adviser|intern|sales|marketing|strategy|operations|growth|business|development|account|recruit\w*|supervisor|administrator|architect|designer|developer|scientist|student|board|member|chair\w*)\b/i;

/** Lowercase, collapse spaces, &→and, strip trailing location/market qualifiers. */
export function normalizeTitle(raw: string | null | undefined): string {
  let s = (raw ?? "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  // Trailing parenthetical qualifier: "director of sales (asia pacific)".
  for (let i = 0; i < 3; i++) {
    const m = /\s*\(([^()]*)\)\s*$/.exec(s);
    if (!m || ROLE_WORDS.test(m[1] ?? "")) break;
    s = s.slice(0, m.index).trim();
  }
  // Trailing segments after " - ", " | ", "," or " – " that carry no role words (regions, markets).
  for (let i = 0; i < 3; i++) {
    const m = /\s*(?:\s[-–—|/]\s|,)\s*([^,|]*)$/.exec(s);
    if (!m || m.index === 0) break;
    const tail = m[1] ?? "";
    if (ROLE_WORDS.test(tail)) break;
    s = s.slice(0, m.index).trim();
  }
  return s
    .replace(/[.;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
