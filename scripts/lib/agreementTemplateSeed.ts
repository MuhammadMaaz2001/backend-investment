import { readFileSync } from "fs";
import { join } from "path";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import * as adminService from "../../src/esign/adminService";
import { raiseTemplatePublish } from "../../src/esign/templatePublish";
import { AGREEMENT_FIELDS, positionFor } from "./agreementTemplateFields";

// scripts/dev-esign-template.ts's work, kept here so a test can run it: the real draft agreement as the next version of
// master_investment_agreement, its roles and measured fields, published by the super admin acting alone (no step-up: no money moves).

export const AGREEMENT_TITLE = "Master Investment Management and Participation Agreement";

export type SeedOutcome =
  | { kind: "refused"; message: string }
  | { kind: "published"; templateId: string; version: number; fields: number };

/** Why the seed must not run, or null. Checked before anything is uploaded or written. */
export async function seedRefusal(): Promise<{ message: string; superAdminId: null } | { message: null; superAdminId: string }> {
  const draft = await prisma.esignTemplate.findFirst({ where: { name: PRIMARY_AGREEMENT_TEMPLATE_NAME, status: "draft" }, select: { id: true, version: true } });
  if (draft) {
    return {
      message: `A draft of ${PRIMARY_AGREEMENT_TEMPLATE_NAME} (version ${draft.version}, id ${draft.id}) already exists. Publish or discard it in admin-web, then run this again. Nothing was uploaded or changed.`,
      superAdminId: null,
    };
  }
  const superAdmin = await prisma.userRole.findFirst({ where: { roleKey: "super_admin" }, select: { userId: true } });
  if (!superAdmin) {
    return { message: "There is no super admin to publish the agreement (run npm run admin:bootstrap or npm run db:create-test-admin first). Nothing was uploaded or changed.", superAdminId: null };
  }
  return { message: null, superAdminId: superAdmin.userId };
}

/** The real agreement PDF in the repository: the dev seed, its test and the staging seed's image copy (Dockerfile) all start from it. */
export const AGREEMENT_PDF_PATH = join(__dirname, "..", "..", "tests", "fixtures", "agreement-template.pdf");

export async function seedAgreementTemplate(pdfPath = AGREEMENT_PDF_PATH): Promise<SeedOutcome> {
  const refusal = await seedRefusal();
  if (refusal.message !== null) return { kind: "refused", message: refusal.message };
  const superAdminId = refusal.superAdminId;

  const template = await draftAgreementTemplate(superAdminId, pdfPath, "dev-seed");
  await raiseTemplatePublish({ id: superAdminId, roles: ["super_admin"] }, template.id, { actorId: superAdminId, ip: null });
  return { kind: "published", templateId: template.id, version: template.version, fields: AGREEMENT_FIELDS.length };
}

/**
 * The next version of master_investment_agreement as a DRAFT, made by `ownerId` exactly as admin-web would: the PDF uploaded, registered, its
 * roles (investor, witness) and every measured field. Publishing it is the caller's (the dev seed: the super admin alone; the staging seed: an
 * admin raises and another approves). The caller has checked no draft of the name exists.
 */
export async function draftAgreementTemplate(ownerId: string, pdfPath: string, keyTag: string): Promise<{ id: string; version: number }> {
  const objectKey = `esign/templates/${keyTag}-${Date.now()}.pdf`;
  await putObject(objectKey, readFileSync(pdfPath), "application/pdf");
  const { template } = await adminService.registerTemplate(ownerId, { name: PRIMARY_AGREEMENT_TEMPLATE_NAME, displayName: AGREEMENT_TITLE, objectKey });

  const ctx = { actorId: ownerId, ip: null };
  const { role: investorRole } = await adminService.createTemplateRole(template.id, { roleKey: EsignRoleKey.investor, label: "Investor", signingOrder: 1, required: true }, ctx);
  const { role: witnessRole } = await adminService.createTemplateRole(template.id, { roleKey: EsignRoleKey.witness, label: "Witness", signingOrder: 2, required: false }, ctx);
  for (const spec of AGREEMENT_FIELDS) {
    await adminService.createField(
      template.id,
      {
        templateRoleId: spec.role === "investor" ? investorRole.id : witnessRole.id,
        type: spec.type,
        label: spec.label,
        fillMode: spec.fillMode,
        dataBinding: spec.dataBinding,
        page: spec.page,
        position: positionFor(spec),
        required: spec.required,
      },
      ctx,
    );
  }
  return { id: template.id, version: template.version };
}
