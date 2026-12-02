/**
 * Person and company name cleaning (spec §7 "Name Cleaning", build prompt §8.7.3).
 * Cleaning never drops a lead; it only changes exported values.
 */

// Emoji, regional-indicator flags, skin-tone modifiers, variation selectors, ZWJ and keycap combiner.
const EMOJI = /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}]|︎|️|‍|⃣/gu;
const SYMBOLS = /\p{S}/gu;
/** Marks that NFKC would turn into letters ("™" -> "TM"), so they are removed before normalising. */
const TRADEMARKS = /[®™©℠℗]/g;

export const NAME_PREFIXES: readonly string[] = Object.freeze([
  "dr",
  "prof",
  "professor",
  "mr",
  "mrs",
  "ms",
  "miss",
  "sir",
]);
const PREFIX_SET = new Set(NAME_PREFIXES);

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Remove emoji + symbols. Returns the cleaned string and whether anything was removed. */
function stripEmojiAndSymbols(input: string, allSymbols = true): { value: string; removed: boolean } {
  const pre = input.replace(TRADEMARKS, "");
  // NFKC itself may legitimately change code points (e.g. full-width letters); that is not a "removal".
  const nf = pre.normalize("NFKC");
  let s = nf.replace(EMOJI, "");
  if (allSymbols) s = s.replace(SYMBOLS, "");
  return { value: s, removed: s !== nf || pre !== input };
}

/** Remove punctuation other than a hyphen/apostrophe between two letters (Mary-Ann, O'Neil). */
function stripStrayPunctuation(input: string): { value: string; removed: boolean } {
  let removed = false;
  const chars = Array.from(input);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i] ?? "";
    if (/\p{P}/u.test(c)) {
      const prev = chars[i - 1] ?? "";
      const next = chars[i + 1] ?? "";
      const inner = /[-'’]/.test(c) && /[\p{L}\p{M}]/u.test(prev) && /\p{L}/u.test(next);
      if (!inner) {
        removed = true;
        out.push(" ");
        continue;
      }
    }
    out.push(c);
  }
  return { value: out.join(""), removed };
}

export function cleanFirstName(raw: string | null | undefined): string {
  const original = (raw ?? "").trim();
  if (!original) return "";
  const a = stripEmojiAndSymbols(original);
  const b = stripStrayPunctuation(a.value);
  let removed = a.removed || b.removed;
  const tokens = collapse(b.value).split(" ").filter(Boolean);
  while (tokens.length > 1 && PREFIX_SET.has((tokens[0] ?? "").toLowerCase())) {
    tokens.shift();
    removed = true;
  }
  if (tokens.length === 0) {
    const fb = collapse(stripEmojiAndSymbols(original).value);
    return fb || original;
  }
  if (removed && tokens.length > 1) return tokens[0] ?? "";
  return tokens.join(" ");
}

export function cleanLastName(raw: string | null | undefined): string {
  const original = (raw ?? "").trim();
  if (!original) return "";
  const v = collapse(stripEmojiAndSymbols(original).value);
  return v || original;
}

export function fullNameOf(first: string, last: string): string {
  return `${first} ${last}`.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- company names

/** Legal suffixes, longest first so "Co Ltd" wins over "Ltd". */
export const LEGAL_SUFFIXES: readonly string[] = Object.freeze([
  "Private Limited",
  "Incorporated",
  "Corporation",
  "Pte Ltd",
  "Pvt Ltd",
  "Pty Ltd",
  "Co Ltd",
  "Limited",
  "L.L.C",
  "S.p.A",
  "GmbH",
  "SARL",
  "Corp",
  "LLC",
  "LLP",
  "Ltd",
  "Inc",
  "PLC",
  "SAS",
  "SRL",
  "L.P",
  "S.A",
  "B.V",
  "LP",
  "Co",
  "AG",
  "SA",
  "BV",
  "NV",
  "Oy",
  "AB",
  "KG",
]);

function suffixPattern(suffix: string): string {
  // Letters may be separated by optional periods/spaces/commas: "L.L.C." "Co., Ltd." "Pte. Ltd".
  const parts = suffix.replace(/\./g, "").split(/\s+/);
  return parts
    .map((word) =>
      Array.from(word)
        .map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(suffix.includes(".") ? "\\.?\\s?" : ""),
    )
    .join("[\\s.,]+");
}

const SUFFIX_RE = new RegExp(`[\\s,]+(?:${LEGAL_SUFFIXES.map(suffixPattern).join("|")})\\.?\\s*$`, "i");

/** Iteratively strip legal suffixes from the end ("Acme Co., Ltd." -> "Acme"). Never returns empty. */
export function stripLegalSuffixes(name: string): string {
  let s = collapse(name);
  for (let i = 0; i < 4; i++) {
    const next = s.replace(SUFFIX_RE, "").replace(/[\s,]+$/, "");
    if (next === s || !next.trim()) break;
    s = next;
  }
  return s;
}

const STOPWORDS = new Set(["and", "of", "the", "for", "&", "a", "an", "de", "la", "le", "y"]);

export function isAcronymLike(s: string): boolean {
  return /^[A-Z][A-Z0-9&]{1,5}$/.test(s.trim());
}

/** Initials of significant words, lowercased: "Golden Star Technology" -> "gst". */
export function acronymOf(name: string): string {
  return collapse(name.replace(/[^\p{L}\p{N}\s&-]/gu, " "))
    .split(/[\s-]+/)
    .filter((w) => w && !STOPWORDS.has(w.toLowerCase()))
    .map((w) => (w[0] ?? "").toLowerCase())
    .join("");
}

/**
 * Is `phrase` a multi-word expansion of `acronym`? Either its initials equal the acronym, or the acronym's
 * letters occur in order in the phrase starting at its first letter ("TFWW" ~ "TForce Worldwide").
 */
export function isExpansionOf(acronym: string, phrase: string): boolean {
  const words = collapse(phrase).split(" ").filter(Boolean);
  if (words.length < 2) return false;
  const acr = acronym.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (acr.length < 2) return false;
  if (acronymOf(phrase) === acr) return true;
  const letters = phrase.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (letters[0] !== acr[0]) return false;
  let j = 0;
  for (const ch of letters) {
    if (ch === acr[j]) j++;
    if (j === acr.length) return true;
  }
  return false;
}

const HEADLINE_SEPARATORS = [" - ", " – ", " — ", " | ", ": ", ", from "];

function splitHeadline(s: string): [string, string] | null {
  let best = -1;
  let sepLen = 0;
  const lower = s.toLowerCase();
  for (const sep of HEADLINE_SEPARATORS) {
    const i = lower.indexOf(sep);
    if (i > 0 && (best < 0 || i < best)) {
      best = i;
      sepLen = sep.length;
    }
  }
  if (best < 0) return null;
  return [s.slice(0, best).trim(), s.slice(best + sepLen).trim()];
}

const trimPunct = (s: string): string =>
  s
    .replace(/^[\s,.;:|&/–—-]+/, "")
    .replace(/[\s,.;:|&/–—-]+$/, "")
    .trim();

export function cleanCompanyName(raw: string | null | undefined): string {
  const original = collapse(raw ?? "");
  if (!original) return "";
  // Companies: only ®™© and emoji are removed ("|", "+", "&" can be meaningful separators/characters).
  let s = collapse(stripEmojiAndSymbols(original, false).value);

  // 1. Parentheticals.
  const paren = /\(([^()]*)\)/;
  for (let guard = 0; guard < 3; guard++) {
    const m = paren.exec(s);
    if (!m) break;
    const inner = collapse(m[1] ?? "");
    const outside = collapse(s.slice(0, m.index) + " " + s.slice(m.index + m[0].length));
    const now = /^(?:now|formerly known as|now part of|now called)\s+(.+)$/i.exec(inner);
    if (now?.[1]) {
      s = now[1];
      continue;
    }
    const outsideCore = stripLegalSuffixes(outside);
    if (isAcronymLike(outsideCore) && isExpansionOf(outsideCore, inner)) {
      s = inner;
      continue;
    }
    // Acronym of the main name, or any other parenthetical remark: drop it.
    s = outside;
  }

  // 2. Headline separators: keep the left part unless it is an acronym expanded on the right.
  const parts = splitHeadline(s);
  if (parts) {
    const [left, right] = parts;
    const leftCore = stripLegalSuffixes(left);
    const rightCore = stripLegalSuffixes(right);
    s = isAcronymLike(leftCore) && isExpansionOf(leftCore, rightCore) ? right : left;
  }

  // 3. Legal suffixes, then trailing punctuation.
  s = trimPunct(stripLegalSuffixes(trimPunct(s)));
  return s || original;
}
