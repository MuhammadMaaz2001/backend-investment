import { PDFDocument } from "pdf-lib";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import * as adminService from "../../src/esign/adminService";
import { EsignFieldFillMode, EsignFieldType, EsignRoleKey, Prisma } from "../../src/generated/prisma/client";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { EsignFieldPosition } from "../../src/esign/fieldPosition";
import { PALETTE_FIELD_TYPES } from "../../src/esign/palette";

const DEFAULT_ADMIN_ID = "00000000-0000-0000-0000-000000000000";

// A small, fast, in-memory PDF (no fixture file needed) — the stamping mechanism (pdf.ts) only
// cares about real page count/size, not document content, so a blank synthetic PDF exercises
// the exact same pdf-lib code path as a real agreement, just much faster to build per test. The
// REAL draft agreement (tests/fixtures/agreement-template.pdf) is used separately in
// tests/esign/real-template.test.ts to prove the actual document works end to end too.
export async function buildSyntheticPdfBytes(pageCount = 2): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) doc.addPage([595, 842]);
  return Buffer.from(await doc.save());
}

/**
 * Test setup only: makes a version live at once, as the esign_template:publish approval would, without the rules or a second admin (the
 * builder's own tests go through the approval). The name's live version, if another, is archived.
 */
export async function publishTestTemplate(templateId: string) {
  const template = await prisma.esignTemplate.findUniqueOrThrow({ where: { id: templateId } });
  await prisma.esignTemplate.updateMany({ where: { name: template.name, status: "active", id: { not: templateId } }, data: { status: "archived" } });
  return prisma.esignTemplate.update({ where: { id: templateId }, data: { status: "active", firstPublishedAt: template.firstPublishedAt ?? new Date() } });
}

export async function createTestTemplate(
  options: { name?: string; activate?: boolean; pdfBytes?: Buffer; displayName?: string } = {},
) {
  const pdfBytes = options.pdfBytes ?? (await buildSyntheticPdfBytes(2));
  const objectKey = `esign/templates/test-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`;
  await putObject(objectKey, pdfBytes, "application/pdf");

  const { template } = await adminService.registerTemplate(DEFAULT_ADMIN_ID, {
    name: options.name ?? PRIMARY_AGREEMENT_TEMPLATE_NAME,
    displayName: options.displayName,
    objectKey,
  });

  if (options.activate !== false) return publishTestTemplate(template.id);
  return prisma.esignTemplate.findUniqueOrThrow({ where: { id: template.id } });
}

/**
 * A published version never changes (the freeze triggers), but many tests publish a template first and add what they need to it after. On a
 * draft these helpers go through the service; on a template this factory already published they write the row directly with the triggers
 * off for that one transaction (the test-setup precedent in CLAUDE.md), and so do field types the builder no longer offers (company, dropdown),
 * which older versions still carry and the signing engine still reads.
 */
async function isDraft(templateId: string): Promise<boolean> {
  const t = await prisma.esignTemplate.findUniqueOrThrow({ where: { id: templateId }, select: { status: true } });
  return t.status === "draft";
}

async function withTriggersOff<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    return work(tx);
  });
}

export async function createRole(
  templateId: string,
  roleKey: EsignRoleKey,
  overrides: { required?: boolean; signingOrder?: number; label?: string } = {},
) {
  // Every version is made with the investor: asking for the investor sets its details. A witness is optional unless a test says otherwise.
  const required = roleKey === "investor" ? true : (overrides.required ?? false);
  if (await isDraft(templateId)) {
    const { role } = await adminService.createTemplateRole(templateId, {
      roleKey: roleKey as "investor" | "witness",
      required: roleKey === "investor" ? undefined : required,
      signingOrder: overrides.signingOrder,
      label: overrides.label,
    });
    return role;
  }
  return withTriggersOff(async (tx) => {
    const investor = roleKey === "investor" ? await tx.esignTemplateRole.findFirst({ where: { templateId, roleKey: "investor" } }) : null;
    if (investor) return tx.esignTemplateRole.update({ where: { id: investor.id }, data: { signingOrder: overrides.signingOrder ?? investor.signingOrder, label: overrides.label ?? investor.label } });
    return tx.esignTemplateRole.create({ data: { templateId, roleKey, required, signingOrder: overrides.signingOrder, label: overrides.label } });
  });
}

/** A signer besides the investor with its own key (guarantor, spouse...), on a draft, through the service. */
export async function createSigner(templateId: string, key: string, overrides: { label?: string; required?: boolean; signingOrder?: number; prompt?: string } = {}) {
  const { role } = await adminService.createTemplateRole(templateId, {
    key,
    label: overrides.label ?? key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, " "),
    required: overrides.required,
    signingOrder: overrides.signingOrder,
    prompt: overrides.prompt,
  });
  return role;
}

interface FieldOverrides {
  templateRoleId?: string;
  type?: EsignFieldType;
  fillMode?: EsignFieldFillMode;
  dataBinding?: string;
  label?: string;
  page?: number;
  required?: boolean;
  options?: unknown;
  position?: EsignFieldPosition;
}

const DEFAULT_POSITION: EsignFieldPosition = { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.05 };

export async function createField(templateId: string, overrides: FieldOverrides = {}) {
  const input = {
    templateRoleId: overrides.templateRoleId,
    type: overrides.type ?? "textbox",
    fillMode: overrides.fillMode ?? "auto",
    dataBinding: overrides.dataBinding,
    label: overrides.label,
    page: overrides.page ?? 1,
    required: overrides.required ?? true,
    position: overrides.position ?? DEFAULT_POSITION,
    options: overrides.options,
  };
  if ((PALETTE_FIELD_TYPES as readonly EsignFieldType[]).includes(input.type) && (await isDraft(templateId))) {
    const { field } = await adminService.createField(templateId, input as Parameters<typeof adminService.createField>[1]);
    return field;
  }
  return withTriggersOff((tx) =>
    tx.esignField.create({
      data: { ...input, templateId, position: input.position as Prisma.InputJsonValue, options: input.options === undefined ? undefined : (input.options as Prisma.InputJsonValue) },
    }),
  );
}

/**
 * A complete, realistic-shaped signable template: an investor role (required) and a witness
 * role (optional, per the Slice 3 decision), a mix of auto/signer_entered/signature fields
 * across both roles and every field type this pass's signing tests need — including one
 * required auto field bound to data that's null until the investor saves it
 * (bankAccountSummary) and one optional auto field that's business-only (company.name), so
 * "required missing blocks signing" / "optional missing renders blank" are both directly
 * testable without hand-building a template per test. Built as a draft, then published.
 */
export async function createSignableTemplate(options: { name?: string } = {}) {
  const draft = await createTestTemplate({ name: options.name, activate: false });
  const investorRole = await createRole(draft.id, EsignRoleKey.investor, { required: true, signingOrder: 1 });
  const witnessRole = await createRole(draft.id, EsignRoleKey.witness, { required: false, signingOrder: 2 });
  const template = draft;
  const fields = {
    investorName: await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "full_name",
      fillMode: "auto",
      dataBinding: "investor.fullName",
      label: "Investor Name",
      page: 1,
      required: true,
    }),
    principal: await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "textbox",
      fillMode: "auto",
      dataBinding: "investment.principal",
      label: "Investment Amount",
      page: 1,
      required: true,
    }),
    bankAccount: await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "textbox",
      fillMode: "auto",
      dataBinding: "investor.bankAccountSummary",
      label: "Bank Account",
      page: 1,
      required: true,
    }),
    companyName: await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "company",
      fillMode: "auto",
      dataBinding: "company.name",
      label: "Company Name",
      page: 1,
      required: false,
    }),
    confirm: await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "checkbox",
      fillMode: "signer_entered",
      label: "I confirm the details above are correct",
      page: 2,
      required: true,
    }),
    choice: await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "dropdown",
      fillMode: "signer_entered",
      label: "Preferred contact method",
      page: 2,
      required: true,
      options: { choices: ["email", "phone"] },
    }),
    investorSignature: await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "signature",
      fillMode: "signature",
      label: "Investor Signature",
      page: 2,
      required: true,
    }),
    witnessName: await createField(template.id, {
      templateRoleId: witnessRole.id,
      type: "full_name",
      fillMode: "signer_entered",
      label: "Witness Name",
      page: 2,
      required: true,
    }),
    witnessSignature: await createField(template.id, {
      templateRoleId: witnessRole.id,
      type: "signature",
      fillMode: "signature",
      label: "Witness Signature",
      page: 2,
      required: true,
    }),
  };

  return { template: await publishTestTemplate(template.id), investorRole, witnessRole, fields };
}
