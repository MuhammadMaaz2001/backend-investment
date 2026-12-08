import { EsignFieldFillMode } from "../../src/generated/prisma/client";
import { PALETTE_FIELD_TYPES } from "../../src/esign/palette";

// The measured field configuration for the real draft agreement
// (tests/fixtures/agreement-template.pdf), shared by scripts/dev-esign-template.ts (which seeds a
// dev database with it) and tests/esign/real-template.test.ts (which proves it against the real
// PDF). Coordinates were measured directly off that PDF with pdfjs-dist — see the header of
// dev-esign-template.ts. Kept free of side effects so a test can import it.

const PAGE_W = 595.3;
const PAGE_H = 841.9;

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

// Converts a measured PDF-space box (x, yBaseline-ish-bottom, width, height, in points, origin
// bottom-left) into the normalized top-left-anchored fraction shape esign_fields.position
// stores — see src/esign/fieldPosition.ts for why this representation was chosen.
export function box(x: number, y: number, w: number, h: number) {
  const topFromPageTop = PAGE_H - y - h;
  return {
    xFrac: round(x / PAGE_W),
    yFrac: round(topFromPageTop / PAGE_H),
    widthFrac: round(w / PAGE_W),
    heightFrac: round(h / PAGE_H),
  };
}

// The position JSON a field is created with: the measured box, plus its wrap and choice settings.
export function positionFor(spec: FieldSpec) {
  return {
    ...box(spec.b.x, spec.b.y, spec.b.w, spec.b.h),
    ...(spec.wraps && { wraps: true }),
    ...(spec.choices && {
      choices: spec.choices.map((c) => ({ value: c.value, xFrac: round(c.x / PAGE_W), widthFrac: round(c.w / PAGE_W) })),
    }),
  };
}

export interface FieldSpec {
  // A long value wraps onto further lines inside the box instead of shrinking to one line (see
  // EsignFieldPosition.wraps). The box's TOP edge is the row's own top; it extends DOWN into the
  // free space beneath the row, so only set it where the page has that space.
  wraps?: boolean;
  // The row prints a list of options rather than a blank, and the template's wording is never
  // covered or replaced: nothing is drawn in the row except an outline round the printed word of
  // the option the value selects (see EsignFieldPosition.choices). `value` is the merged value that
  // selects the option, `x`/`w` the printed word's measured extent in points.
  choices?: { value: string; x: number; w: number }[];
  page: number;
  // Only what the builder's palette offers, so the real agreement is built exactly as an admin would build it.
  type: (typeof PALETTE_FIELD_TYPES)[number];
  fillMode: EsignFieldFillMode;
  dataBinding?: string;
  label: string;
  required: boolean;
  role: "investor" | "witness";
  b: { x: number; y: number; w: number; h: number };
}

export const AGREEMENT_FIELDS: FieldSpec[] = [
  // --- Page 1: cover ---
  // The cover's "Effective Date" (___/ ___ / 2026) is deliberately NOT a field: product decision —
  // the investor writes it by hand, so nothing is ever printed on that row.
  { page: 1, type: "full_name", fillMode: "auto", dataBinding: "investor.fullName", label: "Investor Name (cover)", required: true, role: "investor", b: { x: 174.5, y: 413.2, w: 184.7, h: 12 } },
  { page: 1, type: "textbox", fillMode: "auto", dataBinding: "package.name", label: "Selected Package (cover)", required: true, role: "investor", b: { x: 174.5, y: 383.2, w: 184.7, h: 12 } },
  // Starts just after the "USD " the template prints (which ends at x=199.5), so the value is the amount alone.
  { page: 1, type: "textbox", fillMode: "auto", dataBinding: "investment.principal", label: "Investment Amount (cover)", required: true, role: "investor", b: { x: 203.5, y: 353.2, w: 146.5, h: 12 } },
  // The cover's "Agreement Reference" (BX-INV-2026-____) is intentionally NOT a field: that blank
  // is the agreement's own reference number, filled in elsewhere, and is not the payment
  // reference (BX-<number>), which belongs on the payment instructions and funding screens only.

  // --- Page 3: parties ---
  { page: 3, type: "full_name", fillMode: "auto", dataBinding: "investor.fullName", label: "Investor Name (parties)", required: true, role: "investor", b: { x: 278.7, y: 475.0, w: 282, h: 12 } },
  { page: 3, type: "textbox", fillMode: "auto", dataBinding: "investor.nationalityOrJurisdiction", label: "Nationality / Country of Incorporation", required: true, role: "investor", b: { x: 278.7, y: 459.0, w: 282, h: 12 } },
  // Row 1 = primary identity/registration reference regardless of sub-type; row 2 = tax id
  // only. See CLAUDE.md's e-sign entry for why this template row is ambiguous and how this
  // mapping resolves it.
  { page: 3, type: "textbox", fillMode: "auto", dataBinding: "investor.primaryIdentityNumber", label: "Passport / Registration No.", required: true, role: "investor", b: { x: 278.7, y: 443.0, w: 282, h: 12 } },
  { page: 3, type: "textbox", fillMode: "auto", dataBinding: "investor.taxId", label: "UAE ID / National ID / Tax ID", required: false, role: "investor", b: { x: 278.7, y: 427.0, w: 282, h: 12 } },
  // 1pt taller than its row, still clear of the Tax ID row's line (426.5): a long address takes two 7pt lines, the lower on this
  // row's own line, rather than being cut short. The signature block on page 15 prints it at full size.
  { page: 3, type: "textbox", fillMode: "auto", dataBinding: "investor.address", label: "Residential / Registered Address", required: true, role: "investor", b: { x: 278.7, y: 411.0, w: 282, h: 13 } },
  { page: 3, type: "email", fillMode: "auto", dataBinding: "investor.email", label: "Email Address", required: true, role: "investor", b: { x: 278.7, y: 395.0, w: 282, h: 12 } },
  { page: 3, type: "textbox", fillMode: "auto", dataBinding: "investor.phone", label: "Telephone / WhatsApp", required: true, role: "investor", b: { x: 278.7, y: 379.0, w: 282, h: 12 } },
  // Starts where every other value on this page starts (278.7, just after the label column) and runs
  // to the same right edge; the extra room it needs comes from wrapping onto a second line, in the
  // free space beneath the row, not from moving left.
  { page: 3, type: "textbox", fillMode: "auto", dataBinding: "investor.bankAccountSummary", label: "Bank Account for Distributions (parties)", required: true, role: "investor", wraps: true, b: { x: 278.7, y: 349.0, w: 282, h: 26 } },

  // --- Page 15: execution page ---
  // "Selected Package" and "Payout Frequency" on THIS page are not blanks in the draft: they print
  // the whole option list ("Bronze / Silver / ... / Multi-Asset Fund", "Quarterly / Half-Yearly /
  // Annual / Investor Choice"). That wording is fixed and is never covered, so the chosen option is
  // shown by an outline round its printed word (`choices`; x/w measured glyph by glyph off the PDF).
  // A catalogue name is matched to a printed word tolerantly for case, hyphenation and a leading
  // "the company" ("MULTI-ASSET FUND" outlines "Multi-Asset Fund"), but the whole name must
  // equal the word (see choiceKey in esign/pdf.ts). A package that is not one of the six printed
  // (e.g. "UK Gold Balanced Fund") gets nothing drawn on this row at all; the cover's Selected
  // Package blank names it in full. The payout list prints "Annual" for
  // the value "Yearly"; "Investor Choice" is never a selection an investment can hold.
  {
    page: 15, type: "textbox", fillMode: "auto", dataBinding: "package.name", label: "Selected Package (execution)", required: true, role: "investor",
    choices: [
      { value: "Bronze", x: 210.5, w: 37.3 },
      { value: "Silver", x: 257.4, w: 29.7 },
      { value: "Gold", x: 296.7, w: 25.8 },
      { value: "Platinum", x: 332.1, w: 47.5 },
      { value: "Premium", x: 389.2, w: 48.0 },
      { value: "Multi-Asset Fund", x: 446.9, w: 90.0 },
    ],
    b: { x: 210.5, y: 613.1, w: 326.4, h: 12 },
  },
  // Same on this row: the printed "USD " ends at x=233, so the value starts just after it.
  { page: 15, type: "textbox", fillMode: "auto", dataBinding: "investment.principal", label: "Investment Amount (execution)", required: true, role: "investor", b: { x: 237, y: 597.1, w: 183.5, h: 12 } },
  { page: 15, type: "textbox", fillMode: "auto", dataBinding: "package.roiRange", label: "Target ROI Range", required: false, role: "investor", b: { x: 210.5, y: 581.1, w: 202, h: 12 } },
  { page: 15, type: "textbox", fillMode: "auto", dataBinding: "package.lockInPeriod", label: "Lock-In Period", required: true, role: "investor", b: { x: 210.5, y: 565.1, w: 213.6, h: 12 } },
  {
    page: 15, type: "textbox", fillMode: "auto", dataBinding: "package.payoutFrequency", label: "Payout Frequency (execution)", required: true, role: "investor",
    choices: [
      { value: "Quarterly", x: 210.5, w: 52.6 },
      { value: "Half-Yearly", x: 272.7, w: 60.7 },
      { value: "Yearly", x: 342.6, w: 37.6 },
    ],
    b: { x: 210.5, y: 549.1, w: 261.8, h: 12 },
  },
  // Starts where every other value on this page starts (210.5, the blank's own left edge) and runs
  // to the right edge of the text area. The Beneficiary row sits 16pt below, so this row cannot
  // wrap at full size: a long line shrinks, and one too long for a single line takes two 6.5pt
  // lines inside the row (the lower on the row's own line) rather than being cut.
  { page: 15, type: "textbox", fillMode: "auto", dataBinding: "investor.bankAccountSummary", label: "Investor Bank Account (execution)", required: true, role: "investor", b: { x: 210.5, y: 517.2, w: 350, h: 12 } },
  { page: 15, type: "textbox", fillMode: "auto", dataBinding: "investor.nextOfKinSummary", label: "Beneficiary / Next of Kin (execution)", required: false, role: "investor", wraps: true, b: { x: 210.5, y: 468.2, w: 350, h: 45 } },

  { page: 15, type: "full_name", fillMode: "auto", dataBinding: "investor.fullName", label: "Investor Name (signature block)", required: true, role: "investor", wraps: true, b: { x: 140, y: 384.7, w: 178, h: 27 } },
  { page: 15, type: "signature", fillMode: "signature", label: "Investor Signature", required: true, role: "investor", b: { x: 140, y: 353, w: 175, h: 26 } },
  { page: 15, type: "date_signed", fillMode: "auto", dataBinding: "agreement.effectiveDate", label: "Investor Signing Date", required: true, role: "investor", b: { x: 140, y: 315.7, w: 100, h: 12 } },
  { page: 15, type: "textbox", fillMode: "auto", dataBinding: "investor.primaryIdentityNumber", label: "Investor Passport / ID (signature block)", required: true, role: "investor", wraps: true, b: { x: 140, y: 255.7, w: 178, h: 30 } },
  { page: 15, type: "textbox", fillMode: "auto", dataBinding: "investor.address", label: "Investor Address (signature block)", required: true, role: "investor", wraps: true, b: { x: 140, y: 205.7, w: 178, h: 38 } },
  { page: 15, type: "email", fillMode: "auto", dataBinding: "investor.email", label: "Investor Email (signature block)", required: true, role: "investor", wraps: true, b: { x: 140, y: 167.7, w: 178, h: 34 } },

  // The witness row has only 120pt between its label (ends x=197) and the company column
  // (starts x=322.5). The name used to get 65pt of that (a long name was cut short) with the
  // signature beside it in 52pt. Now the name takes the row's full width and the signature sits
  // directly beneath it, in the free space above "Next of Kin" — the name gets nearly twice the
  // room and the witness's signature more than twice.
  { page: 15, type: "full_name", fillMode: "signer_entered", label: "Witness Name", required: true, role: "witness", b: { x: 200, y: 147.7, w: 118, h: 12 } },
  { page: 15, type: "signature", fillMode: "signature", label: "Witness Signature", required: true, role: "witness", b: { x: 200, y: 124, w: 118, h: 20 } },

  { page: 15, type: "textbox", fillMode: "auto", dataBinding: "investor.nextOfKinSummary", label: "Next of Kin (signature block)", required: false, role: "investor", wraps: true, b: { x: 140, y: 82.7, w: 178, h: 35 } },
];
