import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { getObjectBytes } from "../lib/s3";
import { UnsupportedTextError } from "../lib/pdfFonts";
import { formatPayoutFrequency } from "../lib/payoutFrequency";
import { formatRoiRange } from "../returns/terms";
import { NotFoundError, UnsupportedCharactersError } from "../errors/AppError";
import { esignFieldPositionSchema } from "./fieldPosition";
import { formatOf, type FieldFormat } from "./palette";
import { additionalSigners, isInvestorRole, signerKeyOf, signerRequired } from "../lib/esignSigners";
import type { EsignTemplateRole } from "../generated/prisma/client";
import { stampFields, type FieldRender } from "./pdf";
import type { PreviewSampleKind } from "./previewKinds";

// ==========================================================
// The builder's preview: the version filled with SAMPLE values through the same stampFields that prints a real agreement, so what the
// admin sees is what an investor's document would look like. Never a real investor's details. `long` holds the longest realistic values
// (a long name with a middle name, a 12-digit amount, the longest package name we have, a long address), so a box too small for real data
// shows up here (text shrinks, wraps or is cut short exactly as it would be on a signed agreement).
// ==========================================================


const amount = (n: string) => new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n));
const roi = (min: string, max: string) => formatRoiRange({ min: new Prisma.Decimal(min), max: new Prisma.Decimal(max) })!;

/** One value per data binding (esign/merge.ts's ESIGN_DATA_BINDINGS; a test keeps the two in step). `package.name` in `long` is replaced by the longest real package name. */
export const PREVIEW_SAMPLES: Record<PreviewSampleKind, Record<string, string>> = {
  typical: {
    "investor.fullName": "Sarah Ahmed",
    "investor.nationalityOrJurisdiction": "United Arab Emirates",
    "investor.email": "sarah.ahmed@example.com",
    "investor.phone": "+971 50 123 4567",
    "investor.address": "Villa 12, Street 4, Al Barsha 2, Dubai, United Arab Emirates",
    "investor.primaryIdentityNumber": "P1234567",
    "investor.taxId": "784-1990-1234567-1",
    "investor.bankAccountSummary": "Sarah Ahmed — Emirates NBD — IBAN AE070331234567890123456 — SWIFT EBILAEAD",
    "investor.nextOfKinSummary": "Omar Ahmed (Spouse) +971 50 765 4321",
    "company.name": "Ahmed Holdings LLC",
    "company.jurisdiction": "United Arab Emirates",
    "company.regNumber": "CN-1234567",
    "package.name": "Gold",
    "package.roiRange": roi("12", "18"),
    "package.payoutFrequency": formatPayoutFrequency("quarterly")!,
    "package.lockInPeriod": "3 years",
    "investor.rfid": "BX-RFID-104582",
    "investment.principal": amount("50000"),
    "investment.internalRef": "BX-100234",
  },
  long: {
    "investor.fullName": "Alexandra Catherine Montgomery-Fitzgerald",
    "investor.nationalityOrJurisdiction": "South Georgia and the South Sandwich Islands",
    "investor.email": "alexandra.montgomery-fitzgerald@investments-example.co.uk",
    "investor.phone": "+44 (0) 20 7946 0958 ext. 4521",
    "investor.address":
      "Apartment 2304, Tower B, Marina Heights Residences, 17 Sheikh Mohammed bin Rashid Boulevard, Downtown Dubai, PO Box 123456, Dubai, United Arab Emirates",
    "investor.primaryIdentityNumber": "RC-2026-0123456789-AE",
    "investor.taxId": "GB-UTR-1234567890-AB-0042",
    "investor.bankAccountSummary":
      "Alexandra Catherine Montgomery-Fitzgerald — First Abu Dhabi Bank PJSC — IBAN AE070331234567890123456 — SWIFT NBADAEAAXXX",
    "investor.nextOfKinSummary": "Christopher Alexander James Montgomery-Fitzgerald (Spouse) +44 (0) 20 7946 0123",
    "company.name": "Montgomery-Fitzgerald Global Real Estate and Infrastructure Holdings Limited",
    "company.jurisdiction": "South Georgia and the South Sandwich Islands",
    "company.regNumber": "BVI-2026-0123456789",
    "package.name": "Multi-Asset Fund",
    "package.roiRange": roi("10.25", "18.75"),
    "package.payoutFrequency": formatPayoutFrequency("half_yearly")!,
    "package.lockInPeriod": "5 years (Investor Choice)",
    "investor.rfid": "BX-RFID-987654",
    "investment.principal": amount("123456789012.34"),
    "investment.internalRef": "BX-1234567890",
  },
};

/** A sample person for each signer besides the investor, in signing order, so two signers never look like one (never the investor's details). */
type SamplePerson = { name: string } & Record<FieldFormat, string>;
const SAMPLE_PEOPLE: Record<PreviewSampleKind, SamplePerson[]> = {
  typical: [
    { name: "John Smith", text: "Sample text", email: "john.smith@example.com", phone: "+971501234567", address: "Flat 5, Building 9, Jumeirah Lake Towers, Dubai, United Arab Emirates" },
    { name: "Fatima Khan", text: "Sample text", email: "fatima.khan@example.com", phone: "+971552345678", address: "Apartment 1204, Marina Gate 2, Dubai Marina, Dubai, United Arab Emirates" },
    { name: "David Chen", text: "Sample text", email: "david.chen@example.com", phone: "+6591234567", address: "18 Orchard Road, #05-01, Singapore 238824" },
  ],
  long: [
    {
      name: "Mohammed Abdullah Ibrahim Al-Rashidi",
      text: "A longer sample answer that a signer might type into this box",
      email: "mohammed.abdullah.al-rashidi@witness-services-example.co.uk",
      phone: "+447946095812345",
      address: "Villa 118, Sector 4, Al Mushrif Gardens, 23 Sheikh Zayed bin Sultan Street, Al Mushrif, PO Box 765432, Abu Dhabi, United Arab Emirates",
    },
    {
      name: "Fatima Zahra Abdulrahman Al-Hashimi",
      text: "A longer sample answer that a signer might type into this box",
      email: "fatima.zahra.al-hashimi@guarantor-services-example.co.uk",
      phone: "+971552345678901",
      address: "Penthouse 7, Tower C, The Residences at Emaar Beachfront, King Salman bin Abdulaziz Al Saud Street, PO Box 98765, Dubai, United Arab Emirates",
    },
    {
      name: "Christopher Alexander James Whitmore",
      text: "A longer sample answer that a signer might type into this box",
      email: "christopher.whitmore@joint-holder-services-example.co.uk",
      phone: "+447946095899999",
      address: "Flat 12, Kensington Court Mansions, 1-5 Kensington Court, Kensington, London W8 5DL, United Kingdom",
    },
  ],
};
/** What the investor types into a box of their own (rare: their details are filled from data). */
const SAMPLE_INVESTOR_TYPED: Record<PreviewSampleKind, Partial<Record<FieldFormat, string>>> = {
  typical: { email: PREVIEW_SAMPLES.typical["investor.email"], phone: PREVIEW_SAMPLES.typical["investor.phone"], address: PREVIEW_SAMPLES.typical["investor.address"] },
  long: { email: PREVIEW_SAMPLES.long["investor.email"], phone: PREVIEW_SAMPLES.long["investor.phone"], address: PREVIEW_SAMPLES.long["investor.address"] },
};

function initialsOf(name: string): string {
  return name.split(/[\s-]+/).filter(Boolean).map((w) => w[0]!.toUpperCase()).join("");
}

/** The longest name among the packages we have (the real catalogue's worst case), else the sample's own. */
async function longestPackageName(fallback: string): Promise<string> {
  const rows = await prisma.$queryRaw<{ name: string }[]>`SELECT name FROM packages ORDER BY length(name) DESC, name LIMIT 1`;
  return rows[0]?.name && rows[0].name.length > fallback.length ? rows[0].name : fallback;
}

/** Which signers besides the investor the preview shows as signing: the required ones always, plus the optional ones asked for. */
function previewSigners(roles: EsignTemplateRole[], options: { presentRoles?: string[] | "all"; witness?: boolean }): Set<string> {
  const others = additionalSigners(roles);
  const asked = options.presentRoles === "all" ? others.map(signerKeyOf) : [...(options.presentRoles ?? []), ...(options.witness ? ["witness"] : [])];
  return new Set(others.filter((r) => signerRequired(r) || asked.includes(signerKeyOf(r))).map(signerKeyOf));
}

/**
 * POST /admin/esign/templates/:id/preview. Any status (a draft is the point). The required signers always sign; `presentRoles` adds
 * optional ones (or "all"); `witness: true` is the same as listing the witness. Each signer gets their own sample person. A field on a
 * page the PDF doesn't have is left out, as on a real agreement (the rules list it as a blocker).
 */
export async function renderTemplatePreview(templateId: string, options: { sample: PreviewSampleKind; presentRoles?: string[] | "all"; witness?: boolean }) {
  const template = await prisma.esignTemplate.findUnique({ where: { id: templateId }, include: { fields: true, roles: true } });
  if (!template) throw new NotFoundError("Template");

  const values = { ...PREVIEW_SAMPLES[options.sample] };
  if (options.sample === "long") values["package.name"] = await longestPackageName(values["package.name"]);
  const today = new Date().toISOString().slice(0, 10);
  const present = previewSigners(template.roles, options);
  const people = SAMPLE_PEOPLE[options.sample];
  const personOf = new Map(additionalSigners(template.roles).map((r, i) => [r.id, people[i % people.length]]));
  const roleById = new Map(template.roles.map((r) => [r.id, r]));
  const investorName = values["investor.fullName"];

  const renders: FieldRender[] = [];
  for (const field of template.fields) {
    const parsed = esignFieldPositionSchema.safeParse(field.position);
    if (!parsed.success) continue;
    const position = parsed.data;
    const role = field.templateRoleId ? roleById.get(field.templateRoleId) : undefined;
    const other = role && !isInvestorRole(role) ? role : undefined;
    if (other && !present.has(signerKeyOf(other))) continue;
    const person = other ? personOf.get(other.id) : undefined;
    const label = field.label ?? undefined;

    if (field.fillMode === "auto") {
      const text = field.dataBinding === "agreement.effectiveDate" ? today : field.dataBinding ? values[field.dataBinding] : undefined;
      if (text) renders.push({ kind: "text", page: field.page, position, text, label });
    } else if (field.fillMode === "signature") {
      const name = person?.name ?? investorName;
      renders.push({ kind: "signature", page: field.page, position, method: "typed", typedText: field.type === "initials" ? initialsOf(name) : name, label });
    } else if (field.type === "checkbox") {
      renders.push({ kind: "checkbox", page: field.page, position, checked: true });
    } else {
      const choices = (field.options as { choices?: unknown } | null)?.choices;
      const format = formatOf(field) ?? "text";
      const text =
        field.type === "date_signed" ? today
        : field.type === "full_name" ? (person?.name ?? investorName)
        : Array.isArray(choices) && typeof choices[0] === "string" ? choices[0]
        : person ? person[format]
        : SAMPLE_INVESTOR_TYPED[options.sample][format] ?? people[0][format];
      renders.push({ kind: "text", page: field.page, position, text, label });
    }
  }

  let bytes: Uint8Array;
  try {
    bytes = await stampFields(await getObjectBytes(template.baseFileUrl), renders);
  } catch (err) {
    if (!(err instanceof UnsupportedTextError)) throw err;
    const fields = [...new Set(err.items.map((i) => i.label ?? "A field on the agreement"))];
    throw new UnsupportedCharactersError(`The preview can't print some of its sample text (${fields.join(", ")}).`, { fields });
  }
  return { bytes: Buffer.from(bytes), fileName: `${template.name}-v${template.version}-preview.pdf` };
}
