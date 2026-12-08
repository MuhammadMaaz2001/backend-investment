import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { templateRules } from "../../src/esign/templateRules";
import { AGREEMENT_TITLE, seedAgreementTemplate } from "../../scripts/lib/agreementTemplateSeed";
import { AGREEMENT_FIELDS } from "../../scripts/lib/agreementTemplateFields";
import { createAdmin } from "../factories/users";
import { createTestTemplate } from "../factories/esign";

// npm run dev:esign-template (scripts/lib/agreementTemplateSeed.ts): the real agreement as the next version, published by the super admin;
// refused, before anything is uploaded or written, while a draft of the name is open or when there is no super admin.

describe("the dev agreement template seed", () => {
  it("publishes the real agreement with every measured field, passing every publish rule", async () => {
    const { user } = await createAdmin({ roles: ["super_admin"] });
    const outcome = await seedAgreementTemplate();
    expect(outcome).toMatchObject({ kind: "published", version: 1, fields: AGREEMENT_FIELDS.length });
    if (outcome.kind !== "published") throw new Error("not published");

    const template = await prisma.esignTemplate.findUniqueOrThrow({ where: { id: outcome.templateId } });
    expect(template).toMatchObject({ name: PRIMARY_AGREEMENT_TEMPLATE_NAME, status: "active", displayName: AGREEMENT_TITLE, firstPublishedBy: user.id });
    expect(template.pageSizes).toHaveLength(15);
    expect((await templateRules(prisma, template.id)).blockers).toEqual([]);
    expect(await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "esign_template", entityId: template.id } })).toMatchObject({ status: "approved", directBySuperAdmin: true });
  });

  it("refuses while a draft of the agreement is open, uploading and writing nothing", async () => {
    await createAdmin({ roles: ["super_admin"] });
    const draft = await createTestTemplate({ activate: false });
    const before = { templates: await prisma.esignTemplate.count(), audits: await prisma.auditLog.count() };

    const outcome = await seedAgreementTemplate();
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("not refused");
    expect(outcome.message).toContain(`version ${draft.version}`);
    expect(outcome.message).toContain("Nothing was uploaded or changed");
    expect({ templates: await prisma.esignTemplate.count(), audits: await prisma.auditLog.count() }).toEqual(before);
  });

  it("refuses when there is no super admin to publish it", async () => {
    const outcome = await seedAgreementTemplate();
    expect(outcome).toMatchObject({ kind: "refused" });
    expect(await prisma.esignTemplate.count()).toBe(0);
  });
});
