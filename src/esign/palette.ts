import type { EsignFieldType, EsignRoleKey } from "../generated/prisma/client";
import type { EsignFieldPosition } from "./fieldPosition";

// What the builder may place, and where. Kept free of imports beyond types so the zod schemas (and so the OpenAPI document) can use it.

/** Text: a plain box, or a name or email box (the agreement's own rows use both). */
export const TEXT_FIELD_TYPES = ["textbox", "full_name", "email"] as const satisfies readonly EsignFieldType[];
/** The builder's palette: Text, Date, Signature, Initials, Checkbox. Other types the engine still reads on older versions; none is created new. */
export const PALETTE_FIELD_TYPES = [...TEXT_FIELD_TYPES, "date_signed", "signature", "initials", "checkbox"] as const satisfies readonly EsignFieldType[];
/** What a role create may name as its kind: the investor, or a witness (a named signer with key witness; lib/esignSigners.ts). */
export const SUPPORTED_ROLE_KEYS = ["investor", "witness"] as const satisfies readonly EsignRoleKey[];
/** The kinds of role an agreement can have: the investor, a named signer (additional), or a witness added before named signers. */
export const SIGNER_ROLE_KINDS = ["investor", "witness", "additional"] as const satisfies readonly EsignRoleKey[];
/** The one binding a data-filled date may print: the signing date. */
export const SIGNING_DATE_BINDING = "agreement.effectiveDate";

/** The smallest box, as a fraction of the page (about 3pt on A4): anything smaller can't hold a value. */
export const MIN_FIELD_FRACTION = 0.005;
/** Fractions are stored to 4 decimals, so a box measured flush with the page edge may round a hair past it. */
export const FIELD_EDGE_TOLERANCE = 0.0005;

/** The box lies inside the page. */
export function fitsPage(p: Pick<EsignFieldPosition, "xFrac" | "yFrac" | "widthFrac" | "heightFrac">): boolean {
  return p.xFrac + p.widthFrac <= 1 + FIELD_EDGE_TOLERANCE && p.yFrac + p.heightFrac <= 1 + FIELD_EDGE_TOLERANCE;
}

/**
 * What a box a signer types into must hold, checked at signing (esign/service.ts): text, an email address and a phone number by the
 * registration rules, or an address. Stored in the field's `options.format` (fixed at creation, like its type). A name box (full_name)
 * is text that must also be in Latin letters.
 */
export const FIELD_FORMATS = ["text", "email", "phone", "address"] as const;
export type FieldFormat = (typeof FIELD_FORMATS)[number];

/** The formats each typed box may carry; the first is its format when none is stored. */
export const FORMATS_FOR_TYPE: Partial<Record<EsignFieldType, readonly FieldFormat[]>> = {
  textbox: ["text", "phone", "address"],
  full_name: ["text"],
  email: ["email"],
};

/** The format a typed box is checked by: its stored one, else its type's own. Null for anything that isn't typed text. */
export function formatOf(field: { type: EsignFieldType; fillMode: string; options: unknown }): FieldFormat | null {
  const allowed = FORMATS_FOR_TYPE[field.type];
  if (field.fillMode !== "signer_entered" || !allowed) return null;
  const stored = (field.options as { format?: unknown } | null)?.format;
  return allowed.includes(stored as FieldFormat) ? (stored as FieldFormat) : allowed[0];
}
