import { z } from "zod";
import { isCountryCode } from "./country";

// Validators for the fields every bank account has, shared by the package's receiving account
// (packages/schema.ts), an investor's own account (investors/bank/schema.ts — which then judges the whole
// account for completeness, see investors/bank/evaluate.ts) and a refund's admin-typed sender account
// (refunds/schema.ts) — one definition, so they can never disagree about what a valid value is.
//
// Deliberately loose wherever a rule could reject something real:
//   - country: an ISO 3166-1 alpha-2 code ("GB"), not free text. A name has too many spellings
//     ("UK" / "United Kingdom" / "Great Britain") for a bank to match exactly; the code is
//     unambiguous, is what banks and payment providers themselves use, and can be checked (an
//     unassigned or aliased code such as "UK" is refused).
//   - iban: ISO 13616's own structural envelope (2-letter country code + 2 check digits + up to 30
//     alphanumeric BBAN characters) — every real-world IBAN follows this shape, so enforcing it
//     can't reject a genuinely valid one, while still catching an obvious typo (e.g. a plain
//     account number pasted into the wrong field).
//   - swiftBic: ISO 9362 — exactly 8 or 11 alphanumeric characters.
//   - routing numbers: no format check at all, only 1-34 characters. Routing and clearing codes
//     differ by country and rail, and the value is typed by someone reading it off the real account,
//     so a format rule can only ever reject something valid.

// IBANs and BICs are printed in groups ("GB29 NWBK 6016 1331 9268 19"), so the spaces are removed
// before the shape is checked and the stored value is the compact form.
const stripSpaces = (v: string) => v.replace(/\s+/g, "");

export const ibanSchema = z
  .string()
  .transform(stripSpaces)
  .pipe(z.string().toUpperCase().regex(/^[A-Z]{2}\d{2}[A-Z0-9]{1,30}$/, "Not a valid IBAN (expected e.g. GB29NWBK60161331926819)"));

export const swiftBicSchema = z
  .string()
  .transform(stripSpaces)
  .pipe(z.string().toUpperCase().regex(/^[A-Z0-9]{8}([A-Z0-9]{3})?$/, "Not a valid SWIFT/BIC (expected 8 or 11 characters)"));

// Only a blank value (whitespace alone is refused here; "" is treated as absent by optionalString)
// and an absurdly long one are refused.
export const routingNumberSchema = z.string().trim().min(1).max(34);

export const countrySchema = z
  .string()
  .trim()
  .toUpperCase()
  .refine(isCountryCode, "Must be a two-letter ISO country code, e.g. GB (not UK), AE or US");
