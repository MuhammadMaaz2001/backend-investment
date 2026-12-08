import { randomUUID } from "crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import * as esignService from "../../src/esign/service";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createTestInvestment } from "../factories/investments";
import { createReturnsPackage } from "../factories/returns";
import { approveRequest, createAdminWith, rejectRequest, type TestAdmin } from "../factories/refunds";
import { bareAuthHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { buildSyntheticPdfBytes, createField, createRole, createTestTemplate, publishTestTemplate } from "../factories/esign";

// The e-sign builder (status doc 7.7): a published version never changes (service + triggers), the publish rules, the esign_template:publish
// approval (maker-checker; the super admin alone, no step-up), new versions (one draft per name), the sample preview, discarding a draft,
// and which agreement a package's investors sign.

const POSITION = (y: number) => ({ xFrac: 0.1, yFrac: y, widthFrac: 0.3, heightFrac: 0.02 });

/** A draft that passes every rule: a title, the investor, their name, the amount, the package and a required signature. */
async function publishableDraft(name = PRIMARY_AGREEMENT_TEMPLATE_NAME, displayName = "Investment Agreement") {
  const template = await createTestTemplate({ name, activate: false, displayName });
  const role = await createRole(template.id, "investor", { required: true, signingOrder: 1 });
  await createField(template.id, { templateRoleId: role.id, dataBinding: "investor.fullName", label: "Investor Name", position: POSITION(0.1) });
  await createField(template.id, { templateRoleId: role.id, dataBinding: "investment.principal", label: "Amount", position: POSITION(0.2) });
  await createField(template.id, { templateRoleId: role.id, dataBinding: "package.name", label: "Package", position: POSITION(0.3) });
  const signature = await createField(template.id, { templateRoleId: role.id, type: "signature", fillMode: "signature", label: "Investor Signature", page: 2, position: POSITION(0.8) });
  return { template, role, signature };
}

const publish = (admin: { headers: Record<string, string> }, id: string) => request(app).post(`/admin/esign/templates/${id}/publish`).set(admin.headers).send({});
const detail = (admin: TestAdmin, id: string) => request(app).get(`/admin/esign/templates/${id}`).set(admin.headers);
const statusOf = async (id: string) => (await prisma.esignTemplate.findUniqueOrThrow({ where: { id } })).status;

async function withTriggersOff(sql: (tx: typeof prisma) => Promise<unknown>) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await sql(tx as unknown as typeof prisma);
  });
}

describe("a published version never changes", () => {
  it("every write to a live version is refused (409 TEMPLATE_NOT_EDITABLE); a new version is the way to change it", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template, role, signature } = await publishableDraft();
    await publishTestTemplate(template.id);
    const base = `/admin/esign/templates/${template.id}`;

    const writes = [
      await request(app).patch(base).set(admin.headers).send({ displayName: "Another title" }),
      await request(app).post(`${base}/roles`).set(admin.headers).send({ roleKey: "witness" }),
      await request(app).patch(`${base}/roles/${role.id}`).set(admin.headers).send({ label: "Investor" }),
      await request(app).post(`${base}/fields`).set(admin.headers).send({ templateRoleId: role.id, type: "textbox", fillMode: "auto", dataBinding: "investor.email", page: 1, position: POSITION(0.5) }),
      await request(app).patch(`${base}/fields/${signature.id}`).set(admin.headers).send({ position: POSITION(0.6) }),
      await request(app).delete(`${base}/fields/${signature.id}`).set(admin.headers),
    ];
    for (const res of writes) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("TEMPLATE_NOT_EDITABLE");
    }
    const after = (await detail(admin, template.id)).body;
    expect(after.editable).toBe(false);
    expect(after.template.displayName).toBe("Investment Agreement");
    expect(after.fields).toHaveLength(4);
  });

  it("the database refuses it too: no change, delete or child row on a published version, and never back to draft", async () => {
    const { template, role } = await publishableDraft();
    await publishTestTemplate(template.id);

    await expect(prisma.esignTemplate.update({ where: { id: template.id }, data: { displayName: "Changed" } })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.esignTemplate.update({ where: { id: template.id }, data: { baseFileUrl: "esign/templates/other.pdf" } })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.esignTemplate.update({ where: { id: template.id }, data: { status: "draft" } })).rejects.toThrow(/return to draft/);
    await expect(prisma.esignTemplate.delete({ where: { id: template.id } })).rejects.toThrow(/cannot be deleted/);
    await expect(prisma.esignField.create({ data: { templateId: template.id, templateRoleId: role.id, type: "textbox", fillMode: "auto", dataBinding: "investor.email", page: 1, position: POSITION(0.5) } })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.esignField.deleteMany({ where: { templateId: template.id } })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.esignTemplateRole.update({ where: { id: role.id }, data: { label: "X" } })).rejects.toThrow(/cannot be changed/);

    // Archived the same way; the moves the trigger allows are active -> archived -> active.
    const next = await createTestTemplate({ name: template.name });
    expect(await statusOf(template.id)).toBe("archived");
    await expect(prisma.esignTemplate.update({ where: { id: template.id }, data: { status: "draft" } })).rejects.toThrow(/return to draft/);
    await expect(prisma.esignTemplate.update({ where: { id: template.id }, data: { displayName: "Changed" } })).rejects.toThrow(/cannot be changed/);
    await prisma.esignTemplate.update({ where: { id: next.id }, data: { status: "archived" } });
    await prisma.esignTemplate.update({ where: { id: template.id }, data: { status: "active" } });

    // Its page sizes and file hash may be filled once, from NULL, and never changed after.
    await withTriggersOff((tx) => tx.$executeRaw`UPDATE esign_templates SET page_sizes = NULL, file_sha256 = NULL WHERE id = ${template.id}::uuid`);
    await prisma.esignTemplate.update({ where: { id: template.id }, data: { fileSha256: "abc" } });
    await expect(prisma.esignTemplate.update({ where: { id: template.id }, data: { fileSha256: "def" } })).rejects.toThrow(/cannot be changed/);
  });

  it("a draft waiting for approval can't change either: withdraw the request first", async () => {
    const maker = await createAdminWith(["admin"]);
    const { template } = await publishableDraft();
    const raised = await publish(maker, template.id);
    expect(raised.status).toBe(200);

    const res = await request(app).patch(`/admin/esign/templates/${template.id}`).set(maker.headers).send({ displayName: "Changed" });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: "TEMPLATE_NOT_EDITABLE", details: { approvalRequestId: raised.body.approvalRequest.id } });
    expect((await detail(maker, template.id)).body).toMatchObject({ editable: false, pendingPublishRequestId: raised.body.approvalRequest.id });
  });
});

describe("publishing a version", () => {
  it("is maker-checker: raised by one admin, approved by another; the old version is archived", async () => {
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const v1 = await publishableDraft();
    await publishTestTemplate(v1.template.id);
    const v2 = await createTestTemplate({ name: v1.template.name, activate: false, displayName: "Investment Agreement" });
    const copy = await request(app).post(`/admin/esign/templates/${v1.template.id}/versions`).set(maker.headers).send({});
    expect(copy.status).toBe(409); // one draft per name: v2 is open
    expect((await request(app).delete(`/admin/esign/templates/${v2.id}`).set(maker.headers)).status).toBe(200);
    const draft = (await request(app).post(`/admin/esign/templates/${v1.template.id}/versions`).set(maker.headers).send({})).body.template;

    const raised = await publish(maker, draft.id);
    expect(raised.status).toBe(200);
    expect(raised.body.approvalRequest).toMatchObject({ status: "pending", directBySuperAdmin: false });
    expect(await statusOf(draft.id)).toBe("draft");

    expect((await approveRequest(maker, raised.body.approvalRequest.id)).status).toBe(403); // never the maker
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect(await statusOf(draft.id)).toBe("active");
    expect(await statusOf(v1.template.id)).toBe("archived");
    const published = await prisma.esignTemplate.findUniqueOrThrow({ where: { id: draft.id } });
    expect(published.firstPublishedBy).toBe(checker.user.id);
    expect(published.firstPublishedAt).not.toBeNull();

    const audits = await prisma.auditLog.findMany({ where: { entityId: draft.id, action: { in: ["esign_template_publish_requested", "esign_template_published"] } }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => [a.action, a.actor])).toEqual([["esign_template_publish_requested", maker.user.id], ["esign_template_published", checker.user.id]]);
    expect(JSON.parse(String(audits[1].details))).toMatchObject({ previousActiveId: v1.template.id, rollback: false });
  });

  it("the super admin publishes alone, with no step-up code (no money moves)", async () => {
    const { user } = await createAdmin({ roles: ["super_admin"] });
    const { template } = await publishableDraft();
    const res = await publish({ headers: bareAuthHeaderFor(user.id, { roles: ["super_admin"] }) }, template.id);
    expect(res.status).toBe(200);
    expect(res.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect(await statusOf(template.id)).toBe("active");
  });

  it("is refused while the rules stop it (409 TEMPLATE_NOT_READY with the detail's own list), and raises nothing", async () => {
    const admin = await createAdminWith(["admin"]);
    const template = await createTestTemplate({ activate: false });
    const res = await publish(admin, template.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("TEMPLATE_NOT_READY");
    const shown = (await detail(admin, template.id)).body.blockers;
    expect(res.body.error.details.blockers).toEqual(shown);
    // A new version comes with the investor as its signer, but nothing for them to sign yet.
    expect(shown.map((b: { code: string }) => b.code)).toEqual(["TITLE_MISSING", "NO_INVESTOR_SIGNATURE"]);
    expect(await prisma.approvalRequest.count({ where: { entityType: "esign_template" } })).toBe(0);
  });

  it("refuses the live version, and a second publish while one of the name is waiting", async () => {
    const admin = await createAdminWith(["admin"]);
    const live = await publishableDraft();
    await publishTestTemplate(live.template.id);
    const again = await publish(admin, live.template.id);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("TEMPLATE_ALREADY_LIVE");

    const draft = await publishableDraft("waiting_test");
    const first = await publish(admin, draft.template.id);
    expect(first.status).toBe(200);
    const second = await publish(admin, draft.template.id);
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({ code: "PUBLISH_ALREADY_WAITING", details: { approvalRequestId: first.body.approvalRequest.id } });
  });

  it("refuses to approve a version that changed after it was raised; it stays a draft", async () => {
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const { template, signature } = await publishableDraft();
    const raised = await publish(maker, template.id);
    await withTriggersOff((tx) => tx.esignField.update({ where: { id: signature.id }, data: { position: POSITION(0.7) } }));

    const res = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(res.status).toBe(409);
    expect(await statusOf(template.id)).toBe("draft");
  });

  it("a withdrawn request leaves the draft as it was, editable again", async () => {
    const maker = await createAdminWith(["admin"]);
    const { template } = await publishableDraft();
    const raised = await publish(maker, template.id);
    expect((await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/withdraw`).set(maker.headers).send({})).status).toBe(200);
    expect(await statusOf(template.id)).toBe("draft");
    expect((await detail(maker, template.id)).body).toMatchObject({ editable: true, pendingPublishRequestId: null });
    expect(await prisma.auditLog.count({ where: { entityId: template.id, action: "esign_template_publish_withdrawn" } })).toBe(1);
  });

  it("brings an archived version back (a rollback) through the same rules and approval", async () => {
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const v1 = await publishableDraft();
    await publishTestTemplate(v1.template.id);
    const before = await prisma.esignTemplate.findUniqueOrThrow({ where: { id: v1.template.id } });
    const v2 = (await request(app).post(`/admin/esign/templates/${v1.template.id}/versions`).set(maker.headers).send({})).body.template;
    await publishTestTemplate(v2.id);

    const raised = await publish(maker, v1.template.id);
    expect(raised.status).toBe(200);
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect(await statusOf(v1.template.id)).toBe("active");
    expect(await statusOf(v2.id)).toBe("archived");
    // A rollback keeps the version's first publish.
    expect((await prisma.esignTemplate.findUniqueOrThrow({ where: { id: v1.template.id } })).firstPublishedAt).toEqual(before.firstPublishedAt);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: v1.template.id, action: "esign_template_published" } });
    expect(JSON.parse(String(audit.details))).toMatchObject({ rollback: true, previousActiveId: v2.id });
  });
});

describe("new versions", () => {
  it("a name has one draft at a time (409 TEMPLATE_DRAFT_EXISTS, naming the draft)", async () => {
    const admin = await createAdminWith(["admin"]);
    const live = await publishableDraft();
    await publishTestTemplate(live.template.id);
    const draft = await createTestTemplate({ name: live.template.name, activate: false });

    const objectKey = `esign/templates/${randomUUID()}.pdf`;
    await putObject(objectKey, await buildSyntheticPdfBytes(2), "application/pdf");
    const register = await request(app).post("/admin/esign/templates").set(admin.headers).send({ name: live.template.name, objectKey });
    const copy = await request(app).post(`/admin/esign/templates/${live.template.id}/versions`).set(admin.headers).send({});
    for (const res of [register, copy]) {
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: "TEMPLATE_DRAFT_EXISTS", details: { draftTemplateId: draft.id, version: draft.version } });
    }
  });

  it("copies a version's roles and fields into the next version, on the same PDF, with its title", async () => {
    const admin = await createAdminWith(["admin"]);
    const live = await publishableDraft();
    await publishTestTemplate(live.template.id);

    const res = await request(app).post(`/admin/esign/templates/${live.template.id}/versions`).set(admin.headers).send({});
    expect(res.status).toBe(201);
    const copy = res.body;
    expect(copy.template).toMatchObject({ name: live.template.name, version: live.template.version + 1, status: "draft", copiedFromId: live.template.id, displayName: "Investment Agreement" });
    expect(copy.template.baseFileUrl).toBe(live.template.baseFileUrl);
    expect(copy).toMatchObject({ editable: true, blockers: [], warnings: [] });
    expect(copy.roles.map((r: { roleKey: string }) => r.roleKey)).toEqual(["investor"]);
    expect(copy.fields).toHaveLength(4);
    for (const f of copy.fields) expect(f.templateRoleId).toBe(copy.roles[0].id);
    expect(await prisma.auditLog.count({ where: { entityId: copy.template.id, action: "esign_template_version_copied" } })).toBe(1);
  });

  it("onto a shorter PDF: the fields come too, and the ones off its pages are blockers", async () => {
    const admin = await createAdminWith(["admin"]);
    const live = await publishableDraft();
    await publishTestTemplate(live.template.id);
    const objectKey = `esign/templates/${randomUUID()}.pdf`;
    await putObject(objectKey, await buildSyntheticPdfBytes(1), "application/pdf");

    const res = await request(app).post(`/admin/esign/templates/${live.template.id}/versions`).set(admin.headers).send({ objectKey, displayName: "Shorter Agreement" });
    expect(res.status).toBe(201);
    expect(res.body.template).toMatchObject({ baseFileUrl: objectKey, displayName: "Shorter Agreement" });
    expect(res.body.template.pageSizes).toHaveLength(1);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toEqual(["FIELD_PAGE_MISSING"]);
    expect(res.body.warnings.map((w: { code: string }) => w.code)).toEqual(["PAGE_COUNT_CHANGED"]);
  });

  it("an older version's page sizes and file hash are read from its PDF when first needed, once", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template } = await publishableDraft();
    await publishTestTemplate(template.id);
    await withTriggersOff((tx) => tx.$executeRaw`UPDATE esign_templates SET page_sizes = NULL, file_sha256 = NULL WHERE id = ${template.id}::uuid`);

    const res = await detail(admin, template.id);
    expect(res.status).toBe(200);
    expect(res.body.template.pageSizes).toEqual([{ width: 595, height: 842 }, { width: 595, height: 842 }]);
    const row = await prisma.esignTemplate.findUniqueOrThrow({ where: { id: template.id } });
    expect(row.pageSizes).toEqual([{ width: 595, height: 842 }, { width: 595, height: 842 }]);
    expect(row.fileSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("writing a draft", () => {
  it("refuses a box off the page, a page the PDF doesn't have, and anything outside the palette", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template, role } = await publishableDraft();
    const post = (body: Record<string, unknown>) => request(app).post(`/admin/esign/templates/${template.id}/fields`).set(admin.headers).send({ templateRoleId: role.id, page: 1, position: POSITION(0.5), ...body });

    expect((await post({ type: "textbox", fillMode: "auto", dataBinding: "investor.email", position: { xFrac: 0.8, yFrac: 0.5, widthFrac: 0.3, heightFrac: 0.02 } })).status).toBe(422);
    const page = await post({ type: "textbox", fillMode: "auto", dataBinding: "investor.email", page: 3 });
    expect(page.status).toBe(422);
    expect(page.body.error).toMatchObject({ code: "FIELD_PAGE_MISSING", details: { pageCount: 2 } });
    expect((await post({ type: "company", fillMode: "auto", dataBinding: "company.name" })).status).toBe(422);
    expect((await post({ type: "dropdown", fillMode: "signer_entered", options: { choices: ["a"] } })).status).toBe(422);
    expect((await post({ type: "checkbox", fillMode: "auto", dataBinding: "investor.email" })).status).toBe(422);
    expect((await post({ type: "date_signed", fillMode: "auto", dataBinding: "investor.fullName" })).status).toBe(422);
    expect((await post({ type: "date_signed", fillMode: "auto", dataBinding: "agreement.effectiveDate" })).status).toBe(201);
    expect((await post({ type: "checkbox", fillMode: "signer_entered", label: "I agree" })).status).toBe(201);
    expect((await request(app).post(`/admin/esign/templates/${template.id}/roles`).set(admin.headers).send({ roleKey: "agent" })).status).toBe(422);
  });

  it("changes a draft's title and signers; a signer with boxes can't be removed", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template, role } = await publishableDraft();
    const base = `/admin/esign/templates/${template.id}`;

    const title = await request(app).patch(base).set(admin.headers).send({ displayName: "Master Agreement" });
    expect(title.status).toBe(200);
    expect(title.body.template.displayName).toBe("Master Agreement");
    expect(await prisma.auditLog.count({ where: { entityId: template.id, action: "esign_template_updated" } })).toBe(1);

    expect((await request(app).delete(`${base}/roles/${role.id}`).set(admin.headers)).status).toBe(409);
    const witness = await request(app).post(`${base}/roles`).set(admin.headers).send({ roleKey: "witness", required: false });
    expect(witness.status).toBe(201);
    expect((await request(app).patch(`${base}/roles/${witness.body.role.id}`).set(admin.headers).send({ label: "Witness", signingOrder: 2 })).body.role).toMatchObject({ label: "Witness", signingOrder: 2 });
    expect((await request(app).delete(`${base}/roles/${witness.body.role.id}`).set(admin.headers)).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { entityId: template.id, action: { in: ["esign_template_role_updated", "esign_template_role_deleted"] } } })).toBe(2);
  });
});

describe("the preview", () => {
  async function previewText(admin: TestAdmin, id: string, body: Record<string, unknown>) {
    const res = await request(app).post(`/admin/esign/templates/${id}/preview`).set(admin.headers).send(body);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["cache-control"]).toBe("private, no-store");
    return (await extractPdfText(res.body as Buffer)).join(" ");
  }

  it("fills a draft with sample values, never a real investor's; long uses the longest realistic ones and the longest package name", async () => {
    const admin = await createAdminWith(["admin"]);
    await createApprovedInvestor({ fullName: "Zebulon Quartermaine" });
    const longName = "Investment Portal Diversified Global Real Estate Income and Growth Fund";
    await createReturnsPackage({ name: longName });
    const template = await createTestTemplate({ activate: false, displayName: "Investment Agreement" });
    const investor = await createRole(template.id, "investor");
    const witness = await createRole(template.id, "witness", { required: false });
    const wide = (y: number) => ({ xFrac: 0.05, yFrac: y, widthFrac: 0.9, heightFrac: 0.05, wraps: true });
    await createField(template.id, { templateRoleId: investor.id, dataBinding: "investor.fullName", position: wide(0.1) });
    await createField(template.id, { templateRoleId: investor.id, dataBinding: "package.name", position: wide(0.2) });
    await createField(template.id, { templateRoleId: investor.id, dataBinding: "investment.principal", position: wide(0.3) });
    await createField(template.id, { templateRoleId: witness.id, type: "full_name", fillMode: "signer_entered", position: wide(0.4) });

    const typical = await previewText(admin, template.id, {});
    expect(typical).toContain("Sarah Ahmed");
    expect(typical).toContain("50,000.00");
    expect(typical).not.toContain("Zebulon");
    expect(typical).not.toContain("John Smith"); // the witness's boxes only when asked

    const long = await previewText(admin, template.id, { sample: "long", witness: true });
    expect(long).toContain("Alexandra Catherine Montgomery-Fitzgerald");
    expect(long).toContain("123,456,789,012.34");
    expect(long).toContain(longName);
    expect(long).toContain("Mohammed Abdullah Ibrahim Al-Rashidi");
    expect(long).not.toContain("Zebulon");
    expect(await prisma.auditLog.count({ where: { entityId: template.id, action: { startsWith: "esign_template_preview" } } })).toBe(0);
  });
});

describe("discarding a draft", () => {
  it("removes a draft nobody used, with its roles and fields; never a published one or one sent for approval", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template } = await publishableDraft();
    const preview = await request(app).get(`/admin/esign/templates/${template.id}/deletion`).set(admin.headers);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ kind: "esign_template", deletable: true, blockers: [], willDelete: { roles: 1, fields: 4 } });

    const res = await request(app).delete(`/admin/esign/templates/${template.id}`).set(admin.headers);
    expect(res.status).toBe(200);
    expect(await prisma.esignTemplate.count({ where: { id: template.id } })).toBe(0);
    expect(await prisma.esignField.count({ where: { templateId: template.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { entityId: template.id, action: "esign_template_draft_deleted" } })).toBe(1);

    const live = await publishableDraft();
    await publishTestTemplate(live.template.id);
    const refusedLive = await request(app).delete(`/admin/esign/templates/${live.template.id}`).set(admin.headers);
    expect(refusedLive.status).toBe(409);
    expect(refusedLive.body.error.details.blockers.map((b: { code: string }) => b.code)).toEqual(["TEMPLATE_NOT_DRAFT"]);

    const sent = await publishableDraft("sent_name");
    const raised = await publish(admin, sent.template.id);
    const refusedSent = await request(app).delete(`/admin/esign/templates/${sent.template.id}`).set(admin.headers);
    expect(refusedSent.status).toBe(409);
    expect(refusedSent.body.error.details.blockers).toEqual([
      { code: "TEMPLATE_PUBLISH_PENDING", message: "A publish request for this draft is waiting. Withdraw it first, then discard the draft." },
    ]);
    expect(await prisma.esignTemplate.count({ where: { id: sent.template.id } })).toBe(1);
  });

  it("after a withdrawn or rejected publish, the draft can be discarded and the request still reads in the Approval Center", async () => {
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const withdrawn = await publishableDraft("withdrawn_name", "Withdrawn Agreement");
    const rejected = await publishableDraft("rejected_name", "Rejected Agreement");
    const withdrawnRequest = (await publish(maker, withdrawn.template.id)).body.approvalRequest.id;
    const rejectedRequest = (await publish(maker, rejected.template.id)).body.approvalRequest.id;
    expect((await request(app).post(`/admin/approvals/${withdrawnRequest}/withdraw`).set(maker.headers).send({})).status).toBe(200);
    expect((await rejectRequest(checker, rejectedRequest, "Not this version")).status).toBe(200);

    for (const [template, requestId] of [[withdrawn.template, withdrawnRequest], [rejected.template, rejectedRequest]] as const) {
      const preview = await request(app).get(`/admin/esign/templates/${template.id}/deletion`).set(maker.headers);
      expect(preview.body).toMatchObject({ deletable: true, blockers: [] });
      expect((await request(app).delete(`/admin/esign/templates/${template.id}`).set(maker.headers)).status).toBe(200);
      expect(await prisma.esignTemplate.count({ where: { id: template.id } })).toBe(0);

      const read = await request(app).get(`/admin/approvals/${requestId}`).set(maker.headers);
      expect(read.status).toBe(200);
      expect(read.body.description).toMatchObject({
        label: `Draft version ${template.version} (discarded)`,
        discarded: true,
        template: { id: template.id, name: template.name, title: template.displayName, version: template.version, status: null },
        kind: "first",
        packages: [],
        now: null,
      });
    }
    // The request itself is kept, as history.
    expect(await prisma.approvalRequest.count({ where: { id: { in: [withdrawnRequest, rejectedRequest] } } })).toBe(2);
  });
});

describe("which agreement a package's investors sign", () => {
  it("is the default until a package is given a published template by name; new envelopes pin its live version", async () => {
    const admin = await createAdminWith(["admin"]);
    const defaultTemplate = await publishableDraft();
    await publishTestTemplate(defaultTemplate.template.id);
    const { pkg: gold } = await createReturnsPackage({ name: "Gold" });
    const { pkg: silver } = await createReturnsPackage({ name: "Silver" });
    const url = `/admin/packages/${gold.id}/agreement-template`;

    const before = await request(app).get(url).set(admin.headers);
    expect(before.body.agreementTemplate).toMatchObject({ templateName: null, isDefault: true, effectiveTemplateName: PRIMARY_AGREEMENT_TEMPLATE_NAME, liveVersion: { id: defaultTemplate.template.id } });

    const unpublished = await publishableDraft("gold_agreement", "Gold Agreement");
    const refused = await request(app).put(url).set(admin.headers).send({ templateName: "gold_agreement" });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("TEMPLATE_NOT_PUBLISHED");

    await publishTestTemplate(unpublished.template.id);
    const set = await request(app).put(url).set(admin.headers).send({ templateName: "gold_agreement" });
    expect(set.status).toBe(200);
    expect(set.body.agreementTemplate).toMatchObject({ templateName: "gold_agreement", isDefault: false, liveVersion: { id: unpublished.template.id, title: "Gold Agreement" } });

    const { user, investorProfile } = await createApprovedInvestor();
    const inGold = await createTestInvestment({ investorId: investorProfile.id, packageId: gold.id });
    const inSilver = await createTestInvestment({ investorId: investorProfile.id, packageId: silver.id });
    expect((await esignService.startOrResumeEnvelope(user.id, inGold.id)).envelope.templateId).toBe(unpublished.template.id);
    expect((await esignService.startOrResumeEnvelope(user.id, inSilver.id)).envelope.templateId).toBe(defaultTemplate.template.id);

    // A later version of the package's template reaches new envelopes; the one already started keeps its version.
    const v2 = (await request(app).post(`/admin/esign/templates/${unpublished.template.id}/versions`).set(admin.headers).send({})).body.template;
    await publishTestTemplate(v2.id);
    expect((await esignService.startOrResumeEnvelope(user.id, inGold.id)).envelope.templateId).toBe(unpublished.template.id);
    const later = await createApprovedInvestor();
    const another = await createTestInvestment({ investorId: later.investorProfile.id, packageId: gold.id });
    expect((await esignService.startOrResumeEnvelope(later.user.id, another.id)).envelope.templateId).toBe(v2.id);

    const back = await request(app).put(url).set(admin.headers).send({ templateName: null });
    expect(back.body.agreementTemplate).toMatchObject({ templateName: null, isDefault: true });
    const audits = await prisma.auditLog.findMany({ where: { entityId: gold.id, action: "package_agreement_template_assigned" }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => JSON.parse(String(a.details)))).toEqual([
      { templateName: "gold_agreement", previousTemplateName: null },
      { templateName: null, previousTemplateName: "gold_agreement" },
    ]);
    // The same choice again writes nothing.
    await request(app).put(url).set(admin.headers).send({ templateName: null });
    expect(await prisma.auditLog.count({ where: { entityId: gold.id, action: "package_agreement_template_assigned" } })).toBe(2);
  });

  it("the templates list says which packages use each agreement", async () => {
    const admin = await createAdminWith(["admin"]);
    const main = await publishableDraft();
    await publishTestTemplate(main.template.id);
    const gold = await publishableDraft("gold_agreement", "Gold Agreement");
    await publishTestTemplate(gold.template.id);
    const { pkg: goldPkg } = await createReturnsPackage({ name: "Gold" });
    const { pkg: silverPkg } = await createReturnsPackage({ name: "Silver" });
    await request(app).put(`/admin/packages/${goldPkg.id}/agreement-template`).set(admin.headers).send({ templateName: "gold_agreement" });

    const res = await request(app).get("/admin/esign/templates").set(admin.headers);
    expect(res.status).toBe(200);
    const family = (name: string) => res.body.families.find((f: { name: string }) => f.name === name);
    expect(family("gold_agreement")).toMatchObject({ liveVersionId: gold.template.id, isDefault: false, packages: [{ id: goldPkg.id, name: "Gold" }] });
    expect(family(PRIMARY_AGREEMENT_TEMPLATE_NAME)).toMatchObject({ liveVersionId: main.template.id, isDefault: true, packages: [{ id: silverPkg.id, name: "Silver" }] });
    expect(res.body.templates.find((t: { id: string }) => t.id === gold.template.id).counts).toEqual({ fields: 4, envelopes: 0, signed: 0 });
  });
});

describe("the investor's documents", () => {
  it("title each signed agreement with its version's title", async () => {
    const { pkg } = await createReturnsPackage();
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status: "active" });
    const titled = await createTestTemplate({ name: "titled_agreement", activate: false, displayName: "Master Investment Agreement" });
    await prisma.esignEnvelope.create({ data: { templateId: titled.id, investmentId: investment.id, status: "completed", finalPdfUrl: "esign/envelopes/x/signed.pdf", documentHash: "h", completedDate: new Date(), createdAt: new Date() } });

    const res = await request(app).get("/documents").set(bareAuthHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    expect(res.body.documents.find((d: { kind: string }) => d.kind === "agreement").title).toBe("Master Investment Agreement");
  });
});
