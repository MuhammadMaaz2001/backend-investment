// Country handling for anywhere we store or print a country. A country is stored as its
// ISO 3166-1 alpha-2 code ("GB", "AE"), never a name: a name has too many spellings ("UK",
// "United Kingdom", "Great Britain") for a payment instruction that a bank's staff match
// exactly, whereas the code is unambiguous and is what banks, SWIFT and payment providers
// themselves use. A readable name is derived from the code when something needs to be shown.
//
// Validity comes from the runtime's own CLDR data (Intl.DisplayNames) rather than a hand-kept
// list that could drift: an unassigned code has no display name. Two things it would otherwise
// let through are rejected explicitly: aliases ("UK" resolves to the United Kingdom but isn't
// the ISO code, which is "GB"), and codes that are not countries at all.
//
// The CLDR data also names codes that are not countries: pseudo-locales (XA, XB), groupings (EU, EZ, UN, QO,
// ZZ) and ISO's "exceptionally reserved" codes for places that are not states (AC Ascension, CP Clipperton,
// CQ Sark, DG Diego Garcia, EA Ceuta & Melilla, IC Canary Islands, TA Tristan da Cunha). None can be a bank's
// country or an address's, so none is accepted. The result is the 249 ISO 3166-1 states and territories plus
// XK (Kosovo, which banks and SWIFT use though ISO has not assigned it).

const NOT_A_COUNTRY = new Set(["AC", "CP", "CQ", "DG", "EA", "EU", "EZ", "IC", "QO", "TA", "UN", "XA", "XB", "ZZ"]);

// ISO keeps these ranges free for private use, so a code in them is never a country (XK is the one
// widely-used exception, above), and `AA` / `ZZ` / `Q[M-Z]` / `X[A-Z]` would otherwise slip through if a
// newer CLDR ever named one.
const PRIVATE_USE = /^(AA|Q[M-Z]|X[A-JL-Z]|ZZ)$/;

const regionNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

/**
 * The country shown for an investor: the KYC country of residence; the sign-up country (often never asked, "") only until the case has one.
 * A case saved before countries were ISO codes may hold free text, which is not passed on.
 */
export function investorCountry(kycResidence: string | null | undefined, signUp: string): string | null {
  return kycResidence && isCountryCode(kycResidence) ? kycResidence : signUp || null;
}

export function isCountryCode(code: string): boolean {
  if (!/^[A-Z]{2}$/.test(code)) return false;
  if (NOT_A_COUNTRY.has(code) || PRIVATE_USE.test(code)) return false;
  try {
    // "und-UK" canonicalizes to "und-GB"; a code that changes under canonicalization is an alias.
    if (Intl.getCanonicalLocales(`und-${code}`)[0] !== `und-${code}`) return false;
    return regionNames.of(code) !== undefined;
  } catch {
    return false;
  }
}

/** What to print for a stored country: the English name when it is a code ("PK" -> "Pakistan"), anything else (an older free-text value) as it is. */
export function displayCountry(value: string | null | undefined): string | null {
  if (value == null || value.trim() === "") return null;
  const upper = value.trim().toUpperCase();
  return isCountryCode(upper) ? regionNames.of(upper) ?? value : value;
}

/** The English name for a stored country code, or null when there is no code. */
export function countryName(code: string | null): string | null {
  if (!code) return null;
  return regionNames.of(code) ?? null;
}

// The KYC form takes a country as free text (up to 100 characters), while the account's own country is a code. To count both in one place,
// a typed country is read as a code when it is one ("gb"), else by its English name ("United Kingdom", any case), plus the few short
// names people type. Anything it cannot place is returned trimmed as typed, so it is still counted, just under its own spelling.
const NAME_ALIASES: Record<string, string> = {
  uk: "GB", "great britain": "GB", england: "GB", scotland: "GB", wales: "GB", "northern ireland": "GB",
  usa: "US", "united states of america": "US", america: "US", uae: "AE", "south korea": "KR", "north korea": "KP", russia: "RU", "ivory coast": "CI", turkey: "TR", czechia: "CZ",
};
let codeByName: Map<string, string> | null = null;
function namesToCodes(): Map<string, string> {
  if (codeByName) return codeByName;
  const map = new Map<string, string>();
  for (let a = 65; a <= 90; a += 1) {
    for (let b = 65; b <= 90; b += 1) {
      const code = String.fromCharCode(a, b);
      if (!isCountryCode(code)) continue;
      const name = regionNames.of(code);
      if (name) map.set(name.toLowerCase(), code);
    }
  }
  codeByName = map;
  return map;
}

/** A typed or stored country as its ISO code where it can be placed, else the trimmed text; null when there is nothing. */
export function normalizeCountry(input: string | null | undefined): string | null {
  const text = (input ?? "").trim();
  if (!text) return null;
  const upper = text.toUpperCase();
  if (isCountryCode(upper)) return upper;
  const lower = text.toLowerCase();
  return NAME_ALIASES[lower] ?? namesToCodes().get(lower) ?? text;
}
