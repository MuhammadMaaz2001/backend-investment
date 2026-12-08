import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import { createAdmin, createApprovedInvestor, createUser } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { authHeaderFor } from "../helpers/auth";
import { storeSample } from "../helpers/uploads";
import { buildSyntheticPdfBytes, createTestTemplate } from "../factories/esign";
import * as investmentsService from "../../src/investments/service";

function adminHeaders(userId: string) {
  return authHeaderFor(userId, { roles: ["admin"] });
}

describe("E-sign admin — templates", () => {
  it("presign + register uploads a new template, validating it's a real PDF", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });

    const presignRes = await request(app)
      .post("/admin/esign/templates/presign")
      .set(adminHeaders(user.id))
      .send({ fileName: "agreement.pdf", sizeBytes: 1000 });
    expect(presignRes.status).toBe(200);
    expect(presignRes.body.objectKey).toContain("esign/templates/");

    const pdfBytes = await buildSyntheticPdfBytes(2);
    await putObject(presignRes.body.objectKey, Buffer.from(pdfBytes), "application/pdf");

    const registerRes = await request(app)
      .post("/admin/esign/templates")
      .set(adminHeaders(user.id))
      .send({ name: "master_investment_agreement", objectKey: presignRes.body.objectKey });
    expect(registerRes.status).toBe(201);
    expect(registerRes.body.template.version).toBe(1);
    expect(registerRes.body.template.status).toBe("draft");
    // Whoever uploaded it is named, not a bare id.
    expect(registerRes.body.template.uploadedBy).toEqual({ id: user.id, name: null, email: user.email });
  });

  it("rejects registering a non-PDF object", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const objectKey = "esign/templates/not-a-pdf.pdf";
    await putObject(objectKey, Buffer.from("this is not a pdf"), "application/pdf");

    const res = await request(app)
      .post("/admin/esign/templates")
      .set(adminHeaders(user.id))
      .send({ name: "master_investment_agreement", objectKey });
    expect(res.status).toBe(400);
  });

  it("a second upload of the same name becomes version 2, a draft (publishing it: tests/esign/template-builder.test.ts)", async () => {
    const v1 = await createTestTemplate({ name: "versioned_template" });
    const v2 = await createTestTemplate({ name: "versioned_template", activate: false });
    expect(v2.version).toBe(v1.version + 1);
    expect(v2.status).toBe("draft");
    expect((await prisma.esignTemplate.findUniqueOrThrow({ where: { id: v1.id } })).status).toBe("active");
  });

  it("non-admin roles get 403; unauthenticated gets 401", async () => {
    const { user } = await createUser({ roles: ["investor"] });
    const forbidden = await request(app).get("/admin/esign/templates").set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(forbidden.status).toBe(403);

    const unauthenticated = await request(app).get("/admin/esign/templates");
    expect(unauthenticated.status).toBe(401);
  });

  it("lists known data bindings", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const res = await request(app).get("/admin/esign/data-bindings").set(adminHeaders(user.id));
    expect(res.status).toBe(200);
    expect(res.body.bindings.length).toBeGreaterThan(5);
    expect(res.body.bindings.map((b: { key: string }) => b.key)).toContain("investor.fullName");
  });
});

describe("E-sign admin — roles + fields", () => {
  it("creates a role, rejects a duplicate signer on the same template; the investor's entry is updated, never doubled", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const template = await createTestTemplate({ activate: false });

    const first = await request(app)
      .post(`/admin/esign/templates/${template.id}/roles`)
      .set(adminHeaders(user.id))
      .send({ roleKey: "witness", signingOrder: 2 });
    expect(first.status).toBe(201);

    const dup = await request(app)
      .post(`/admin/esign/templates/${template.id}/roles`)
      .set(adminHeaders(user.id))
      .send({ roleKey: "witness" });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("ROLE_KEY_TAKEN");

    const investor = await request(app)
      .post(`/admin/esign/templates/${template.id}/roles`)
      .set(adminHeaders(user.id))
      .send({ roleKey: "investor", signingOrder: 1 });
    expect(investor.status).toBe(201);
    expect(await prisma.esignTemplateRole.count({ where: { templateId: template.id, roleKey: "investor" } })).toBe(1);
  });

  it("creating a field validates fillMode/type/dataBinding consistency", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const template = await createTestTemplate({ activate: false });
    const position = { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.05 };

    // auto without dataBinding -> 422
    const noBinding = await request(app)
      .post(`/admin/esign/templates/${template.id}/fields`)
      .set(adminHeaders(user.id))
      .send({ type: "textbox", fillMode: "auto", page: 1, position });
    expect(noBinding.status).toBe(422);

    // unknown dataBinding -> 400
    const unknownBinding = await request(app)
      .post(`/admin/esign/templates/${template.id}/fields`)
      .set(adminHeaders(user.id))
      .send({ type: "textbox", fillMode: "auto", dataBinding: "not.a.real.key", page: 1, position });
    expect(unknownBinding.status).toBe(400);

    // signature type without fillMode=signature -> 422
    const wrongFillMode = await request(app)
      .post(`/admin/esign/templates/${template.id}/fields`)
      .set(adminHeaders(user.id))
      .send({ type: "signature", fillMode: "signer_entered", page: 1, position });
    expect(wrongFillMode.status).toBe(422);

    // fillMode=signature on a non-signature type -> 422
    const wrongType = await request(app)
      .post(`/admin/esign/templates/${template.id}/fields`)
      .set(adminHeaders(user.id))
      .send({ type: "textbox", fillMode: "signature", page: 1, position });
    expect(wrongType.status).toBe(422);

    // valid auto field -> 201
    const ok = await request(app)
      .post(`/admin/esign/templates/${template.id}/fields`)
      .set(adminHeaders(user.id))
      .send({ type: "full_name", fillMode: "auto", dataBinding: "investor.fullName", page: 1, position, required: true });
    expect(ok.status).toBe(201);
    expect(ok.body.field.dataBinding).toBe("investor.fullName");

    // patch — move it
    const patched = await request(app)
      .patch(`/admin/esign/templates/${template.id}/fields/${ok.body.field.id}`)
      .set(adminHeaders(user.id))
      .send({ position: { xFrac: 0.2, yFrac: 0.2, widthFrac: 0.3, heightFrac: 0.05 } });
    expect(patched.status).toBe(200);
    expect(patched.body.field.position.xFrac).toBe(0.2);

    // delete
    const deleted = await request(app)
      .delete(`/admin/esign/templates/${template.id}/fields/${ok.body.field.id}`)
      .set(adminHeaders(user.id));
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
  });

  it("rejects a field whose templateRoleId belongs to a different template", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const templateA = await createTestTemplate({ name: "template-a", activate: false });
    const templateB = await createTestTemplate({ name: "template-b", activate: false });

    const roleOnB = await request(app)
      .post(`/admin/esign/templates/${templateB.id}/roles`)
      .set(adminHeaders(user.id))
      .send({ roleKey: "investor" });
    expect(roleOnB.status).toBe(201);

    const res = await request(app)
      .post(`/admin/esign/templates/${templateA.id}/fields`)
      .set(adminHeaders(user.id))
      .send({
        templateRoleId: roleOnB.body.role.id,
        type: "textbox",
        fillMode: "auto",
        dataBinding: "investor.fullName",
        page: 1,
        position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.05 },
      });
    expect(res.status).toBe(404);
  });
});

describe("E-sign admin — countersignature", () => {
  async function committedInvestment(userId: string) {
    const pkg = await createPublishedPackageWithAllocations();
    const { investment } = await investmentsService.commit(userId, {
      packageId: pkg.package.id,
      principal: "50000.00",
      payoutFrequency: "yearly" as never,
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
    });
    return investment;
  }

  it("presign + register records a countersignature and marks it countersigned; a repeat upload replaces it", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: investor } = await createApprovedInvestor();
    const investment = await committedInvestment(investor.id);

    const presignRes = await request(app)
      .post(`/admin/esign/investments/${investment.id}/countersignature/presign`)
      .set(adminHeaders(admin.id))
      .send({ fileName: "scan.pdf", mimeType: "application/pdf", sizeBytes: 1000 });
    expect(presignRes.status).toBe(200);
    await storeSample(presignRes.body.objectKey, "application/pdf");

    const registerRes = await request(app)
      .post(`/admin/esign/investments/${investment.id}/countersignature`)
      .set(adminHeaders(admin.id))
      .send({ objectKey: presignRes.body.objectKey });
    expect(registerRes.status).toBe(201);
    expect(registerRes.body.countersignature.signed).toBe(true);
    const firstId = registerRes.body.countersignature.id;

    const getRes = await request(app)
      .get(`/admin/esign/investments/${investment.id}/countersignature`)
      .set(adminHeaders(admin.id));
    expect(getRes.status).toBe(200);
    expect(getRes.body.viewUrl).toContain("http");

    // Repeat upload — same row, not a new one.
    const secondPresign = await request(app)
      .post(`/admin/esign/investments/${investment.id}/countersignature/presign`)
      .set(adminHeaders(admin.id))
      .send({ fileName: "replacement.pdf", mimeType: "application/pdf", sizeBytes: 1000 });
    await storeSample(secondPresign.body.objectKey, "application/pdf");
    const secondRegisterRes = await request(app)
      .post(`/admin/esign/investments/${investment.id}/countersignature`)
      .set(adminHeaders(admin.id))
      .send({ objectKey: secondPresign.body.objectKey });
    expect(secondRegisterRes.status).toBe(201);
    expect(secondRegisterRes.body.countersignature.id).toBe(firstId);
    expect(secondRegisterRes.body.countersignature.url).toBe(secondPresign.body.objectKey);

    const count = await prisma.document.count({ where: { investmentId: investment.id, type: "agreement" } });
    expect(count).toBe(1);
  });

  it("404s for an unknown investment, and 404s GET when nothing has been recorded", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: investor } = await createApprovedInvestor();
    const investment = await committedInvestment(investor.id);

    const presignUnknown = await request(app)
      .post("/admin/esign/investments/00000000-0000-0000-0000-000000000000/countersignature/presign")
      .set(adminHeaders(admin.id))
      .send({ fileName: "scan.pdf", mimeType: "application/pdf", sizeBytes: 1000 });
    expect(presignUnknown.status).toBe(404);

    const getNothing = await request(app)
      .get(`/admin/esign/investments/${investment.id}/countersignature`)
      .set(adminHeaders(admin.id));
    expect(getNothing.status).toBe(404);
  });
});
