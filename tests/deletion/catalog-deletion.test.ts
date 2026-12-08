import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject } from "../../src/lib/s3";
import { authHeaderFor, bareAuthHeaderFor } from "../helpers/auth";
import { freshTotp } from "../helpers/mfa";
import { storeSample } from "../helpers/uploads";
import { createAdmin, createUser } from "../factories/users";
import { createCategory, createDraftPackage, createPublishedPackageWithAllocations, createSpv, saveTestBankDetails } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";

// Permanent delete of a draft package nobody invested in, an unused SPV and an unused category: the preview and the delete agree, a blocker
// refuses with the same list and deletes nothing, the audit entry is written with the name (never an email), stored files go after the commit,
// and the super admin needs the step-up code while an admin does not.

async function admin(roles = ["admin"]) {
  const { user } = await createAdmin({ roles });
  return { user, headers: authHeaderFor(user.id, { roles }) };
}

const auditFor = (entityId: string) => prisma.auditLog.findMany({ where: { entityId } });

/** A draft package with content in most of its tables, and stored files (a registered cover, a draft update's image, an upload never registered). */
async function draftWithContent() {
  const { user } = await createAdmin();
  const pkg = await createDraftPackage({ name: "Solar Draft" });
  const category = await createCategory();
  const now = new Date();
  const cover = `packages/${pkg.id}/cover/${randomUUID()}-cover.png`;
  const stray = `packages/${pkg.id}/media/${randomUUID()}-never-registered.png`;
  const updateImage = `packages/${pkg.id}/update_image/${randomUUID()}.png`;
  for (const key of [cover, stray, updateImage]) await storeSample(key, "image/png");
  await prisma.package.update({ where: { id: pkg.id }, data: { coverImageUrl: cover } });
  await prisma.packageAllocation.create({ data: { packageId: pkg.id, categoryId: category.id, weight: "1.0000" } });
  await prisma.packageSection.create({ data: { packageId: pkg.id, blockType: "richtext", content: "<p>About</p>", displayOrder: 0 } });
  await prisma.packageFaq.create({ data: { packageId: pkg.id, question: "When?", answerHtml: "<p>Soon</p>" } });
  await prisma.packageMedia.create({ data: { packageId: pkg.id, type: "image", url: cover } });
  await prisma.packagePreviewLink.create({ data: { packageId: pkg.id, tokenHash: randomUUID(), createdBy: user.id, createdAt: now, expiresAt: new Date(now.getTime() + 3_600_000) } });
  await saveTestBankDetails(pkg.id);
  const update = await prisma.packageUpdate.create({ data: { packageId: pkg.id, title: "Draft news", bodyHtml: "<p>News</p>", createdBy: user.id } });
  await prisma.packageUpdateImage.create({ data: { updateId: update.id, objectKey: updateImage } });
  return { pkg, category, keys: [cover, stray, updateImage] };
}

describe("DELETE /admin/packages/:id", () => {
  it("previews, then deletes a draft package with its content, audits it by name, and removes its stored files", async () => {
    const a = await admin();
    const { pkg, category, keys } = await draftWithContent();

    const preview = await request(app).get(`/admin/packages/${pkg.id}/deletion`).set(a.headers);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ kind: "package", id: pkg.id, deletable: true, blockers: [], subject: { name: "Solar Draft", status: "draft" } });
    expect(preview.body.willDelete).toMatchObject({ allocations: 1, sections: 1, faqs: 1, media: 1, previewLinks: 1, bankDetails: 1, draftUpdates: 1, updateImages: 1 });

    const res = await request(app).delete(`/admin/packages/${pkg.id}`).set(a.headers);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: "package", id: pkg.id, deletable: true, willDelete: preview.body.willDelete });

    expect(await prisma.package.count({ where: { id: pkg.id } })).toBe(0);
    expect(await prisma.packageUpdate.count({ where: { packageId: pkg.id } })).toBe(0);
    expect(await prisma.packageUpdateImage.count({ where: { objectKey: keys[2] } })).toBe(0);
    expect(await prisma.category.count({ where: { id: category.id } })).toBe(1); // the category stays
    for (const key of keys) expect(await headObject(key)).toBeNull();

    const audit = await auditFor(pkg.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: a.user.id, action: "package_deleted", entity: "package" });
    const details = JSON.parse(audit[0].details!);
    expect(details).toMatchObject({ name: "Solar Draft", status: "draft", deleted: preview.body.willDelete });
    expect(audit[0].details).not.toMatch(/@/);
  });

  it("refuses a published package, and a draft that was once published, has an investment or has internal notes; nothing is deleted or audited", async () => {
    const a = await admin();
    const published = (await createPublishedPackageWithAllocations()).package;
    const res = await request(app).delete(`/admin/packages/${published.id}`).set(a.headers);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("NOT_DELETABLE");
    const codes = res.body.error.details.blockers.map((b: { code: string }) => b.code);
    expect(codes).toEqual(expect.arrayContaining(["PACKAGE_NOT_DRAFT", "PACKAGE_WAS_PUBLISHED"]));

    // Set back to draft: its version history still blocks it.
    await prisma.package.update({ where: { id: published.id }, data: { status: "draft" } });
    const again = await request(app).get(`/admin/packages/${published.id}/deletion`).set(a.headers);
    expect(again.body.deletable).toBe(false);
    expect(again.body.blockers.map((b: { code: string }) => b.code)).toContain("PACKAGE_WAS_PUBLISHED");

    const withDraftInvestment = await createDraftPackage();
    const { investorProfile } = await createUser();
    await createTestInvestment({ investorId: investorProfile.id, packageId: withDraftInvestment.id });
    const r2 = await request(app).delete(`/admin/packages/${withDraftInvestment.id}`).set(a.headers);
    expect(r2.status).toBe(409);
    expect(r2.body.error.details.blockers).toEqual([expect.objectContaining({ code: "PACKAGE_HAS_INVESTMENTS" })]);

    const withNote = await createDraftPackage();
    await prisma.packageInternalNote.create({ data: { packageId: withNote.id, authorId: a.user.id, body: "Check the lease" } });
    const r3 = await request(app).delete(`/admin/packages/${withNote.id}`).set(a.headers);
    expect(r3.status).toBe(409);
    expect(r3.body.error.details.blockers).toEqual([expect.objectContaining({ code: "PACKAGE_HAS_NOTES" })]);

    for (const id of [published.id, withDraftInvestment.id, withNote.id]) {
      expect(await prisma.package.count({ where: { id } })).toBe(1);
      expect(await auditFor(id)).toEqual([]);
    }
  });

  it("checks again inside the delete: a blocker added after the preview refuses it and keeps the files", async () => {
    const a = await admin();
    const { pkg, keys } = await draftWithContent();
    expect((await request(app).get(`/admin/packages/${pkg.id}/deletion`).set(a.headers)).body.deletable).toBe(true);
    const { investorProfile } = await createUser();
    await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id });
    const res = await request(app).delete(`/admin/packages/${pkg.id}`).set(a.headers);
    expect(res.status).toBe(409);
    expect(await prisma.package.count({ where: { id: pkg.id } })).toBe(1);
    for (const key of keys) expect(await headObject(key)).not.toBeNull();
  });

  it("404s an unknown package", async () => {
    const a = await admin();
    expect((await request(app).get(`/admin/packages/${randomUUID()}/deletion`).set(a.headers)).status).toBe(404);
    expect((await request(app).delete(`/admin/packages/${randomUUID()}`).set(a.headers)).status).toBe(404);
  });
});

describe("who may delete, and the super admin's step-up code", () => {
  it("lets an admin delete without a code and refuses every other role", async () => {
    for (const role of ["finance_admin", "compliance_admin"]) {
      const other = await admin([role]);
      const pkg = await createDraftPackage();
      expect((await request(app).get(`/admin/packages/${pkg.id}/deletion`).set(other.headers)).status).toBe(403);
      expect((await request(app).delete(`/admin/packages/${pkg.id}`).set(other.headers)).status).toBe(403);
    }
    const { user: investor } = await createUser();
    const pkg = await createDraftPackage();
    expect((await request(app).delete(`/admin/packages/${pkg.id}`).set(authHeaderFor(investor.id))).status).toBe(403);
    const a = await admin();
    expect((await request(app).delete(`/admin/packages/${pkg.id}`).set(bareAuthHeaderFor(a.user.id, { roles: ["admin"] }))).status).toBe(200);
  });

  it("needs a fresh code from the super admin: none or a wrong one is 403 and deletes nothing; a fresh one deletes", async () => {
    const { user } = await createAdmin({ roles: ["super_admin"] });
    const headers = bareAuthHeaderFor(user.id, { roles: ["super_admin"] });
    const spv = await createSpv({ name: "Spare SPV" });

    const none = await request(app).delete(`/admin/spvs/${spv.id}`).set(headers);
    expect(none.status).toBe(403);
    expect(none.body.error.code).toBe("STEP_UP_REQUIRED");
    const wrong = await request(app).delete(`/admin/spvs/${spv.id}`).set({ ...headers, "X-Step-Up-Code": "000000" });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe("STEP_UP_INVALID");
    expect(await prisma.spv.count({ where: { id: spv.id } })).toBe(1);

    // The preview writes nothing and needs no code.
    expect((await request(app).get(`/admin/spvs/${spv.id}/deletion`).set(headers)).status).toBe(200);
    const ok = await request(app).delete(`/admin/spvs/${spv.id}`).set({ ...headers, "X-Step-Up-Code": await freshTotp(user.id) });
    expect(ok.status).toBe(200);
    expect(await prisma.spv.count({ where: { id: spv.id } })).toBe(0);
  });
});

describe("DELETE /admin/spvs/:id and /admin/categories/:id", () => {
  it("deletes an SPV with no category, and refuses one with a category", async () => {
    const a = await admin();
    const unused = await createSpv({ name: "Unused SPV" });
    const res = await request(app).delete(`/admin/spvs/${unused.id}`).set(a.headers);
    expect(res.status).toBe(200);
    expect(res.body.subject).toMatchObject({ name: "Unused SPV" });
    expect((await auditFor(unused.id))[0]).toMatchObject({ action: "spv_deleted", entity: "spv" });

    const used = await createSpv();
    await createCategory({ spvId: used.id });
    const refused = await request(app).delete(`/admin/spvs/${used.id}`).set(a.headers);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.blockers).toEqual([expect.objectContaining({ code: "SPV_HAS_CATEGORIES" })]);
  });

  it("deletes a category never used, and refuses one a package allocates to or a ledger account names", async () => {
    const a = await admin();
    const unused = await createCategory({ name: "Spare vertical" });
    const res = await request(app).delete(`/admin/categories/${unused.id}`).set(a.headers);
    expect(res.status).toBe(200);
    expect(await prisma.category.count({ where: { id: unused.id } })).toBe(0);
    expect((await auditFor(unused.id))[0]).toMatchObject({ action: "category_deleted", entity: "category" });

    const allocated = await createCategory();
    const pkg = await createDraftPackage();
    await prisma.packageAllocation.create({ data: { packageId: pkg.id, categoryId: allocated.id, weight: "1.0000" } });
    const r1 = await request(app).get(`/admin/categories/${allocated.id}/deletion`).set(a.headers);
    expect(r1.body).toMatchObject({ deletable: false, blockers: [expect.objectContaining({ code: "CATEGORY_IN_PACKAGES" })] });
    expect((await request(app).delete(`/admin/categories/${allocated.id}`).set(a.headers)).status).toBe(409);

    const inLedger = await createCategory();
    await prisma.$transaction((tx) =>
      tx.ledgerAccount.createMany({ data: [{ ownerType: "category", ownerId: inLedger.id, accountType: "category_allocation", currency: "USD" }], skipDuplicates: true }),
    );
    const r2 = await request(app).delete(`/admin/categories/${inLedger.id}`).set(a.headers);
    expect(r2.status).toBe(409);
    expect(r2.body.error.details.blockers).toEqual([expect.objectContaining({ code: "CATEGORY_IN_LEDGER" })]);
  });
});
