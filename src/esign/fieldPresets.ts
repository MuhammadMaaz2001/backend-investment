import type { EsignFieldFillMode } from "../generated/prisma/client";
import { SIGNING_DATE_BINDING, type FieldFormat, type PALETTE_FIELD_TYPES } from "./palette";

// ==========================================================
// Quick fields: ready-made boxes on top of the five base types, so the admin doesn't set up a common field by hand. Every preset is
// one of the palette's types with its fill mode, binding (when filled from data) and format (when typed) already chosen; nothing here
// is a new field type. GET /admin/esign/field-presets lists them; POST …/fields takes `preset` in place of type/fillMode/dataBinding.
// Type imports only, so the zod schemas (and so the OpenAPI document) can use it.
// ==========================================================

export const FIELD_PRESET_GROUPS = ["investor", "investment", "dates", "other_signer"] as const;
export type FieldPresetGroup = (typeof FIELD_PRESET_GROUPS)[number];

export interface FieldPreset {
  key: string;
  label: string;
  group: FieldPresetGroup;
  type: (typeof PALETTE_FIELD_TYPES)[number];
  fillMode: EsignFieldFillMode;
  /** The detail it prints (esign/merge.ts), for a box filled from data. */
  dataBinding: string | null;
  /** What a typed box must hold, checked at signing. */
  format: FieldFormat | null;
  /** The box's size when first placed, as fractions of the page (A4: 1 = 595pt wide, 842pt high). */
  defaultSize: { widthFrac: number; heightFrac: number };
  /** Whether the box starts out required. */
  required: boolean;
  /** investor: the investor's own box (filled from data); other_signer: typed by another signer at signing (the witness today). */
  signer: "investor" | "other_signer";
}

const LINE = 0.022;
const auto = (key: string, label: string, group: FieldPresetGroup, dataBinding: string, widthFrac: number, extra: Partial<FieldPreset> = {}): FieldPreset => ({
  key,
  label,
  group,
  type: "textbox",
  fillMode: "auto",
  dataBinding,
  format: null,
  defaultSize: { widthFrac, heightFrac: LINE },
  required: true,
  signer: "investor",
  ...extra,
});
const typed = (key: string, label: string, type: FieldPreset["type"], format: FieldFormat, widthFrac: number, heightFrac = LINE): FieldPreset => ({
  key,
  label,
  group: "other_signer",
  type,
  fillMode: "signer_entered",
  dataBinding: null,
  format,
  defaultSize: { widthFrac, heightFrac },
  required: true,
  signer: "other_signer",
});

export const FIELD_PRESETS: readonly FieldPreset[] = [
  auto("investor_full_name", "Investor's full name", "investor", "investor.fullName", 0.35, { type: "full_name" }),
  auto("investor_email", "Investor's email", "investor", "investor.email", 0.35, { type: "email" }),
  auto("investor_phone", "Investor's phone", "investor", "investor.phone", 0.25),
  auto("investor_address", "Investor's address", "investor", "investor.address", 0.5, { defaultSize: { widthFrac: 0.5, heightFrac: 0.045 } }),
  auto("investor_nationality", "Investor's nationality", "investor", "investor.nationalityOrJurisdiction", 0.25),
  auto("investor_identity_number", "Identity document number", "investor", "investor.primaryIdentityNumber", 0.25),
  auto("investment_amount", "Investment amount", "investment", "investment.principal", 0.2),
  auto("package_name", "Package name", "investment", "package.name", 0.3),
  auto("tenure", "Tenure", "investment", "package.lockInPeriod", 0.2),
  auto("payout_frequency", "Payout frequency", "investment", "package.payoutFrequency", 0.2),
  // An investor gets their RFID when their first investment is activated, so on a first agreement it prints blank: never required.
  auto("investor_rfid", "Investor reference (RFID)", "investment", "investor.rfid", 0.2, { required: false }),
  // The effective date is the signing date (Slice 3 plan); both presets print it.
  auto("effective_date", "Effective date", "dates", SIGNING_DATE_BINDING, 0.18, { type: "date_signed" }),
  auto("signing_date", "Signing date", "dates", SIGNING_DATE_BINDING, 0.18, { type: "date_signed" }),
  typed("signer_name", "Their name", "full_name", "text", 0.35),
  typed("signer_email", "Their email", "email", "email", 0.35),
  typed("signer_phone", "Their phone", "textbox", "phone", 0.25),
  typed("signer_address", "Their address", "textbox", "address", 0.5, 0.045),
];

export const FIELD_PRESET_KEYS = [
  "investor_full_name",
  "investor_email",
  "investor_phone",
  "investor_address",
  "investor_nationality",
  "investor_identity_number",
  "investment_amount",
  "package_name",
  "tenure",
  "payout_frequency",
  "investor_rfid",
  "effective_date",
  "signing_date",
  "signer_name",
  "signer_email",
  "signer_phone",
  "signer_address",
] as const;
export type FieldPresetKey = (typeof FIELD_PRESET_KEYS)[number];

export function fieldPreset(key: FieldPresetKey): FieldPreset {
  return FIELD_PRESETS.find((p) => p.key === key)!;
}

/** Bindings that are blank until later in the investor's life, so a box showing one can't be required (esign/templateRules.ts). */
export const NEVER_REQUIRED_BINDINGS: Record<string, string> = { "investor.rfid": "an investor gets their RFID only when their first investment is activated" };
