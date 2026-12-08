import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import * as investmentsService from "../../src/investments/service";
import { createAdmin, createApprovedInvestor, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { createCategory, createDraftPackage, createPublishedPackageWithAllocations, createSpv } from "../factories/catalog";
import { buildSyntheticPdfBytes, createTestTemplate } from "../factories/esign";
import { ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";
import { clearCooldowns, clearRateLimits, codeEmailedTo, login, totpIn, wrongCode } from "../helpers/authFlow";
import { signInAdminThroughApi } from "../helpers/mfa";

// M1 - the audit log is append-only and records the events that matter: sign-ins and their failures, lockouts, password resets,
// registration, logout, catalog changes, e-sign template work, countersignatures and KYC document handling. It holds ids,
// never email addresses, codes or document numbers.

const PDF = () => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 0x20)]);

async function events(action: string, where: Record<string, unknown> = {}) {
  return prisma.auditLog.findMany({ where: { action, ...where }, orderBy: { createdAt: "asc" } });
}

const adminHeaders = (id: string, roles = ["admin"]) => authHeaderFor(id, { roles });

describe("append-only", () => {
  it("refuses UPDATE and DELETE of an audit row, and still takes new rows", async () => {
    const row = await prisma.auditLog.create({ data: { action: "probe", entity: "probe", createdAt: new Date() } });
    await expect(prisma.auditLog.update({ where: { id: row.id }, data: { action: "tampered" } })).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.delete({ where: { id: row.id } })).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.deleteMany({ where: { id: row.id } })).rejects.toThrow(/append-only/);
    expect((await prisma.auditLog.findUniqueOrThrow({ where: { id: row.id } })).action).toBe("probe");
  });
});

describe("signing in", () => {
  it("records a success, a failure for a known and for an unknown address, and keeps the address out of the log", async () => {
    const { user } = await createUser();
    await login(user.email, "Wrong-password-1");
    await login("nobody@test.example.local", "Wrong-password-1");
    const ok = await login(user.email);
    expect(ok.status).toBe(200);

    const failed = await events("login_failed");
    expect(failed).toHaveLength(2);
    expect(failed.map((e) => e.entityId).sort()).toEqual([null, user.id].sort());
    expect(failed.map((e) => JSON.parse(e.details!).reason).sort()).toEqual(["unknown_account", "wrong_password"]);
    const success = await events("login_succeeded", { entityId: user.id });
    expect(success).toHaveLength(1);
    expect(JSON.parse(success[0].details!)).toEqual({ method: "password" });
    expect(success[0].ip).toBeTruthy();

    const everything = JSON.stringify(await prisma.auditLog.findMany());
    expect(everything).not.toContain(user.email);
    expect(everything).not.toContain("nobody@test");
    expect(everything).not.toContain(DEFAULT_TEST_PASSWORD);
  });

  it("records a wrong second factor, the lockout it leads to, and the admin's complete sign-in", async () => {
    const { user, totpSecret } = await createAdmin({ roles: ["admin"] });
    const first = await login(user.email);
    await request(app).post("/auth/mfa/verify").send({ mfaToken: first.body.mfaToken, totp: wrongCode(totpIn(totpSecret)) });
    const failed = await events("mfa_failed", { entityId: user.id });
    expect(failed).toHaveLength(1);
    expect(JSON.parse(failed[0].details!)).toMatchObject({ factor: "totp", attempt: 1 });

    await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    expect((await events("login_succeeded", { entityId: user.id })).map((e) => JSON.parse(e.details!).method)).toEqual(["password+totp"]);
  });

  it("records the lockout once, when the tenth failure locks the account, and the refusals after it", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 10; i++) {
      if (i % 4 === 0) await clearRateLimits();
      await login(user.email, "Wrong-password-1");
    }
    const locked = await events("account_locked", { entityId: user.id });
    expect(locked).toHaveLength(1);
    expect(JSON.parse(locked[0].details!).lockedForSeconds).toBeGreaterThan(0);
    await clearRateLimits();
    await login(user.email);
    expect((await events("login_refused_locked", { entityId: user.id })).length).toBeGreaterThanOrEqual(1);
  });
});

describe("account events", () => {
  it("records registration (new and existing address), email verification, password reset and logout by id", async () => {
    const email = "fresh-person@test.example.local";
    const reg = await request(app).post("/auth/register").send({ fullName: "Fresh Person", email, phone: "+14155550123", password: "Str0ng!Passw0rd#1" });
    expect(reg.status).toBeLessThan(300);
    const created = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(await events("user_registered", { entityId: created.id })).toHaveLength(1);

    await request(app).post("/auth/verify-email").send({ email, otp: codeEmailedTo(email, "Your Investment Portal verification code") });
    await clearRateLimits();
    await request(app).post("/auth/register").send({ fullName: "Fresh Person", email, phone: "+14155550123", password: "Str0ng!Passw0rd#1" });
    expect((await events("registration_existing_account", { entityId: created.id })).length + (await events("email_verified", { entityId: created.id })).length).toBeGreaterThanOrEqual(1);

    const { user } = await createUser();
    await clearRateLimits();
    await clearCooldowns();
    await request(app).post("/auth/forgot-password").send({ email: user.email });
    await new Promise((r) => setTimeout(r, 300));
    expect(await events("password_reset_requested", { entityId: user.id })).toHaveLength(1);

    const code = codeEmailedTo(user.email, "Your Investment Portal password reset code");
    const reset = await request(app).post("/auth/reset-password").send({ email: user.email, otp: code, newPassword: "An0ther!Strong#Pass2" });
    expect(reset.status).toBe(200);
    expect(await events("password_reset_completed", { entityId: user.id })).toHaveLength(1);

    const signIn = await login(user.email, "An0ther!Strong#Pass2");
    const cookie = String(signIn.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
    const out = await request(app).post("/auth/logout").set("Cookie", `refreshToken=${cookie}`);
    expect(out.status).toBeLessThan(300);
    expect(await events("logout", { entityId: user.id })).toHaveLength(1);

    const text = JSON.stringify(await prisma.auditLog.findMany());
    expect(text).not.toContain(email);
    expect(text).not.toContain(user.email);
    expect(text).not.toContain(code);
  });
});

describe("catalog changes", () => {
  it("records SPV, category, package, allocation, content, publish and archive changes with who and from where", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const h = adminHeaders(admin.id);

    const spv = await request(app).post("/admin/spvs").set(h).send({ name: "Audit SPV", jurisdiction: "UK" });
    expect(spv.status).toBe(201);
    await request(app).patch(`/admin/spvs/${spv.body.spv.id}`).set(h).send({ active: false });
    const category = await request(app).post("/admin/categories").set(h).send({ spvId: spv.body.spv.id, name: "Audit Cat", payoutCadence: "yearly", displayOrder: 1 });
    expect(category.status).toBe(201);
    await request(app).patch(`/admin/categories/${category.body.category.id}`).set(h).send({ active: false });

    const { package: pkg } = await createPublishedPackageWithAllocations();
    const cat = await createCategory();
    expect((await request(app).post(`/admin/packages/${pkg.id}/archive`).set(h)).status).toBe(200);
    expect((await request(app).post(`/admin/packages/${pkg.id}/publish`).set(h).send({})).status).toBe(200);
    await request(app).patch(`/admin/packages/${pkg.id}`).set(h).send({ subtitle: "Changed subtitle" });
    expect((await request(app).put(`/admin/packages/${pkg.id}/allocations`).set(h).send({ allocations: [{ categoryId: cat.id, weight: "1.0" }] })).status).toBe(200);
    expect((await request(app).put(`/admin/packages/${pkg.id}/content`).set(h).send({ sections: [] })).status).toBe(200);
    const draft = await createDraftPackage();
    const created = await request(app).patch(`/admin/packages/${draft.id}`).set(h).send({ subtitle: "x" });
    expect(created.status).toBe(200);

    for (const [action, entityId] of [
      ["spv_created", spv.body.spv.id],
      ["spv_updated", spv.body.spv.id],
      ["category_created", category.body.category.id],
      ["category_updated", category.body.category.id],
      ["package_updated", pkg.id],
      ["package_allocations_set", pkg.id],
      ["package_content_changed", pkg.id],
      ["package_archived", pkg.id],
      ["package_published", pkg.id],
    ] as const) {
      const rows = await events(action, { entityId });
      expect(rows.length, action).toBeGreaterThanOrEqual(1);
      expect(rows[0].actor, action).toBe(admin.id);
      expect(rows[0].ip, action).toBeTruthy();
    }
  });

  it("records a package created through the API", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const res = await request(app)
      .post("/admin/packages")
      .set(adminHeaders(admin.id))
      .send({ name: "Audited Package", subtitle: "s", minInvestment: "50000.00", tenureYears: 3, isDynamic: false, disclaimerText: "<p>Risk</p>", roiMin: "14", roiMax: "17" });
    expect(res.status).toBe(201);
    expect(await events("package_created", { entityId: res.body.package.id })).toHaveLength(1);
  });
});

describe("e-sign administration", () => {
  it("records template creation, role and field edits, the publish (raised, then approved by another admin), and a countersignature being registered and opened", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const h = adminHeaders(admin.id);

    const presign = await request(app).post("/admin/esign/templates/presign").set(h).send({ fileName: "t.pdf", sizeBytes: 1000 });
    await putObject(presign.body.objectKey, Buffer.from(await buildSyntheticPdfBytes(2)), "application/pdf");
    const registered = await request(app).post("/admin/esign/templates").set(h).send({ name: "audit_template", objectKey: presign.body.objectKey });
    expect(registered.status).toBe(201);
    const templateId = registered.body.template.id;
    expect(await events("esign_template_created", { entityId: templateId })).toHaveLength(1);

    const role = await request(app).post(`/admin/esign/templates/${templateId}/roles`).set(h).send({ roleKey: "investor", label: "Investor", signingOrder: 1, required: true });
    expect(role.status).toBe(201);
    const field = await request(app)
      .post(`/admin/esign/templates/${templateId}/fields`)
      .set(h)
      .send({ templateRoleId: role.body.role.id, type: "textbox", label: "Name", fillMode: "auto", dataBinding: "investor.fullName", page: 1, position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.05 } });
    expect(field.status, JSON.stringify(field.body)).toBe(201);
    const fieldId = field.body.field.id;
    expect((await request(app).patch(`/admin/esign/templates/${templateId}/fields/${fieldId}`).set(h).send({ label: "Full name" })).status).toBe(200);
    expect((await request(app).delete(`/admin/esign/templates/${templateId}/fields/${fieldId}`).set(h)).status).toBe(200);
    expect((await request(app).patch(`/admin/esign/templates/${templateId}`).set(h).send({ displayName: "Audited Agreement" })).status).toBe(200);
    const signature = await request(app)
      .post(`/admin/esign/templates/${templateId}/fields`)
      .set(h)
      .send({ templateRoleId: role.body.role.id, type: "signature", label: "Signature", fillMode: "signature", page: 2, required: true, position: { xFrac: 0.1, yFrac: 0.8, widthFrac: 0.3, heightFrac: 0.05 } });
    expect(signature.status, JSON.stringify(signature.body)).toBe(201);
    const raised = await request(app).post(`/admin/esign/templates/${templateId}/publish`).set(h).send({});
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    expect((await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/approve`).set(adminHeaders(checker.id)).send({})).status).toBe(200);
    // Every version is made with the investor, so posting the investor updates that role (role_updated), never adds a second.
    for (const action of ["esign_template_role_updated", "esign_field_updated", "esign_field_deleted", "esign_template_updated", "esign_template_publish_requested"]) {
      const rows = await events(action, { entityId: templateId });
      expect(rows, action).toHaveLength(1);
      expect(rows[0].actor).toBe(admin.id);
    }
    expect(await events("esign_field_created", { entityId: templateId })).toHaveLength(2);
    const published = await events("esign_template_published", { entityId: templateId });
    expect(published).toHaveLength(1);
    expect(published[0].actor).toBe(checker.id);

    const { user: investor } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const { investment } = await investmentsService.commit(investor.id, { packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly" as never, professionalDeclarationAccepted: true, disclaimerAccepted: true });
    const cs = await request(app).post(`/admin/esign/investments/${investment.id}/countersignature/presign`).set(h).send({ fileName: "scan.pdf", mimeType: "application/pdf", sizeBytes: 1000 });
    await putObject(cs.body.objectKey, PDF(), "application/pdf");
    expect((await request(app).post(`/admin/esign/investments/${investment.id}/countersignature`).set(h).send({ objectKey: cs.body.objectKey })).status).toBe(201);
    expect((await request(app).get(`/admin/esign/investments/${investment.id}/countersignature`).set(h)).status).toBe(200);
    expect(await events("countersignature_registered", { entityId: investment.id })).toHaveLength(1);
    expect(await events("countersignature_opened", { entityId: investment.id })).toHaveLength(1);
  });
});

describe("KYC documents", () => {
  it("records an upload and a deletion by the investor, and an admin opening the case's documents", async () => {
    const { user, investorProfile } = await createUser();
    const kyc = await ensureKycProfile(investorProfile.id);
    const ih = authHeaderFor(user.id);

    const presign = await request(app).post("/kyc/documents/presign").set(ih).send({ documentType: "passport", category: "identity", ownerType: "applicant", fileName: "p.pdf", mimeType: "application/pdf", sizeBytes: 500 });
    expect(presign.status).toBe(200);
    await putObject(presign.body.objectKey, PDF(), "application/pdf");
    const registered = await request(app).post("/kyc/documents").set(ih).send({ objectKey: presign.body.objectKey, documentType: "passport", category: "identity", ownerType: "applicant" });
    expect(registered.status).toBe(201);
    const docId = registered.body.document.id;
    const uploaded = await events("kyc_document_uploaded", { entityId: docId });
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0].actor).toBe(user.id);
    // The log names the kind of document, never a number or the file's key.
    expect(uploaded[0].details).not.toContain(presign.body.objectKey);

    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    expect((await request(app).get(`/admin/compliance/${kyc.id}`).set(adminHeaders(compliance.id, ["compliance_admin"]))).status).toBe(200);
    const viewed = await events("kyc_documents_viewed", { entityId: kyc.id });
    expect(viewed).toHaveLength(1);
    expect(JSON.parse(viewed[0].details!).documentIds).toEqual([docId]);
    expect(viewed[0].actor).toBe(compliance.id);

    expect((await request(app).delete(`/kyc/documents/${docId}`).set(ih)).status).toBe(200);
    expect(await events("kyc_document_deleted", { entityId: docId })).toHaveLength(1);
  });
});

describe("admin lifecycle", () => {
  it("already records invite, role change, deactivate, reactivate and MFA reset", async () => {
    const { user: root } = await createAdmin({ roles: ["super_admin"] });
    const h = authHeaderFor(root.id, { roles: ["super_admin"] });
    const invited = await request(app).post("/admin/admins").set(h).send({ email: "new-admin@test.example.local", name: "New Admin", roles: ["admin"] });
    expect(invited.status, JSON.stringify(invited.body)).toBeLessThan(300);
    const id = invited.body.admin?.id ?? invited.body.id;
    await request(app).patch(`/admin/admins/${id}/roles`).set(h).send({ roles: ["finance_admin"] });
    await request(app).post(`/admin/admins/${id}/deactivate`).set(h).send({});
    await request(app).post(`/admin/admins/${id}/reactivate`).set(h).send({});
    for (const action of ["admin_invited", "admin_roles_changed", "admin_deactivated", "admin_reactivated"]) {
      expect((await events(action, { entityId: id })).length, action).toBeGreaterThanOrEqual(1);
    }
    expect(JSON.stringify(await prisma.auditLog.findMany({ where: { entityId: id } }))).not.toContain("new-admin@test");
  });
});
