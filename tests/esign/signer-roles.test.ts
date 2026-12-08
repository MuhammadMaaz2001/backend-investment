import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { templateRules } from "../../src/esign/templateRules";
import { generateSigningCertificate } from "../../src/statements/investorDocuments";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createField, createRole, createSigner, createTestTemplate, publishTestTemplate } from "../factories/esign";
import { createAdminWith, type TestAdmin } from "../factories/refunds";
import { TEST_BANK_ACCOUNT, ensureValidatedAccount } from "../factories/bank";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { openApiDocumentFor } from "../../src/openapi/split";

// Custom signer roles (status doc 7.7, Phase 3; lib/esignSigners.ts): the investor always signs; the admin adds others (a witness,
// guarantor, spouse...), each required or optional, all signing in person on the investor's device. presentRoles says who is signing;
// witnessPresent still works for an app that hasn't switched.

const POSITION = (y: number) => ({ xFrac: 0.1, yFrac: y, widthFrac: 0.3, heightFrac: 0.02 });
const rolesUrl = (id: string) => `/admin/esign/templates/${id}/roles`;

describe("defining signers", () => {
  it("every new version comes with the investor; others are added by key, optional unless required, with a question", async () => {
    const admin = await createAdminWith(["admin"]);
    const template = await createTestTemplate({ activate: false, displayName: "Investment Agreement" });
    const detail = await request(app).get(`/admin/esign/templates/${template.id}`).set(admin.headers);
    expect(detail.body.roles).toEqual([expect.objectContaining({ roleKey: "investor", signerKey: "investor", mustSign: true, label: "Investor" })]);

    const guarantor = await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "guarantor", label: "Guarantor" });
    expect(guarantor.status, JSON.stringify(guarantor.body)).toBe(201);
    expect(guarantor.body.role).toMatchObject({ roleKey: "additional", key: "guarantor", signerKey: "guarantor", label: "Guarantor", required: false, mustSign: false, prompt: null, question: "Do you have a Guarantor?", signingOrder: 2 });
    const spouse = await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "spouse", label: "Spouse", required: true, prompt: "Is your spouse here to sign?" });
    expect(spouse.body.role).toMatchObject({ required: true, mustSign: true, question: "Is your spouse here to sign?", signingOrder: 3 });
    const witness = await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ roleKey: "witness" });
    expect(witness.body.role).toMatchObject({ roleKey: "additional", key: "witness", label: "Witness", required: false });

    // The investor's own entry is updated, never doubled; they always sign and are never removed.
    const investorAgain = await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ roleKey: "investor", label: "Investor / Subscriber" });
    expect(investorAgain.body.role).toMatchObject({ roleKey: "investor", label: "Investor / Subscriber", required: true });
    expect(await prisma.esignTemplateRole.count({ where: { templateId: template.id, roleKey: "investor" } })).toBe(1);
    const investorId = investorAgain.body.role.id as string;
    expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ roleKey: "investor", required: false })).body.error.code).toBe("INVESTOR_ALWAYS_SIGNS");
    expect((await request(app).patch(`${rolesUrl(template.id)}/${investorId}`).set(admin.headers).send({ required: false })).body.error.code).toBe("INVESTOR_ALWAYS_SIGNS");
    const removeInvestor = await request(app).delete(`${rolesUrl(template.id)}/${investorId}`).set(admin.headers);
    expect(removeInvestor.status).toBe(409);
    expect(removeInvestor.body.error.code).toBe("INVESTOR_ALWAYS_SIGNS");

    // Keys and names are unique in a version; a key is a slug and never "investor"; a signer needs a name.
    expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "guarantor", label: "Second Guarantor" })).body.error.code).toBe("ROLE_KEY_TAKEN");
    expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "co_guarantor", label: " guarantor" })).body.error.code).toBe("ROLE_LABEL_TAKEN");
    expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "investor", label: "Other" })).status).toBe(422);
    expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "Joint Holder", label: "Joint Holder" })).status).toBe(422);
    expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "joint_holder" })).status).toBe(422);
    expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "joint_holder", roleKey: "witness", label: "Joint Holder" })).status).toBe(422);

    // The question can be changed and reset.
    const reworded = await request(app).patch(`${rolesUrl(template.id)}/${guarantor.body.role.id}`).set(admin.headers).send({ prompt: "Will your guarantor sign today?" });
    expect(reworded.body.role.question).toBe("Will your guarantor sign today?");
    const reset = await request(app).patch(`${rolesUrl(template.id)}/${guarantor.body.role.id}`).set(admin.headers).send({ prompt: null });
    expect(reset.body.role).toMatchObject({ prompt: null, question: "Do you have a Guarantor?" });

    // At most six besides the investor.
    for (const key of ["joint_holder", "attorney", "trustee"]) {
      expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key, label: key.replace("_", " ") })).status).toBe(201);
    }
    expect((await request(app).post(rolesUrl(template.id)).set(admin.headers).send({ key: "notary", label: "Notary" })).body.error.code).toBe("TOO_MANY_SIGNERS");
  });

  it("the database holds the same rules: a named signer has a key and a name, and keys are unique in a version", async () => {
    const template = await createTestTemplate({ activate: false });
    await expect(prisma.esignTemplateRole.create({ data: { templateId: template.id, roleKey: "additional", label: "Guarantor" } })).rejects.toThrow();
    await expect(prisma.esignTemplateRole.create({ data: { templateId: template.id, roleKey: "additional", key: "guarantor" } })).rejects.toThrow();
    await expect(prisma.esignTemplateRole.create({ data: { templateId: template.id, roleKey: "additional", key: "investor", label: "Investor 2" } })).rejects.toThrow();
    await prisma.esignTemplateRole.create({ data: { templateId: template.id, roleKey: "witness", label: "Old Witness" } });
    // An older witness row and a named signer keyed witness are the same signer.
    await expect(prisma.esignTemplateRole.create({ data: { templateId: template.id, roleKey: "additional", key: "witness", label: "New Witness" } })).rejects.toThrow();
  });

  it("a new version copied from one with an older witness makes it a named, optional signer", async () => {
    const admin = await createAdminWith(["admin"]);
    const v1 = await createTestTemplate({ name: "legacy_witness", displayName: "Agreement" });
    await createRole(v1.id, "witness", { required: true, label: "Witness" });
    const copy = await request(app).post(`/admin/esign/templates/${v1.id}/versions`).set(admin.headers).send({});
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    const roles = copy.body.roles as { roleKey: string; key: string | null; required: boolean }[];
    expect(roles.map((r) => [r.roleKey, r.key, r.required])).toEqual([["investor", null, true], ["additional", "witness", false]]);
  });

  it("each signer besides the investor needs a required signature and name box of their own to publish", async () => {
    const template = await createTestTemplate({ activate: false, displayName: "Agreement" });
    const investor = await createRole(template.id, "investor");
    await createField(template.id, { templateRoleId: investor.id, type: "signature", fillMode: "signature", position: POSITION(0.8) });
    const guarantor = await createSigner(template.id, "guarantor");
    const blockers = (await templateRules(prisma, template.id)).blockers.map((b) => b.code);
    expect(blockers).toEqual(["ROLE_SIGNATURE_MISSING", "ROLE_NAME_MISSING"]);
    await createField(template.id, { templateRoleId: guarantor.id, type: "signature", fillMode: "signature", position: POSITION(0.85) });
    await createField(template.id, { templateRoleId: guarantor.id, type: "full_name", fillMode: "signer_entered", position: POSITION(0.5) });
    expect((await templateRules(prisma, template.id)).blockers).toEqual([]);
  });
});

/** A published agreement: the investor, an optional witness, a REQUIRED guarantor and an optional spouse, each with name and signature. */
async function threeSignerTemplate() {
  const template = await createTestTemplate({ activate: false, displayName: "Joint Investment Agreement" });
  const investor = await createRole(template.id, "investor");
  const witness = await createRole(template.id, "witness");
  const guarantor = await createSigner(template.id, "guarantor", { required: true });
  const spouse = await createSigner(template.id, "spouse");
  const f = {
    investorName: await createField(template.id, { templateRoleId: investor.id, dataBinding: "investor.fullName", position: POSITION(0.05) }),
    investorSignature: await createField(template.id, { templateRoleId: investor.id, type: "signature", fillMode: "signature", position: POSITION(0.1) }),
    witnessName: await createField(template.id, { templateRoleId: witness.id, type: "full_name", fillMode: "signer_entered", position: POSITION(0.2) }),
    witnessSignature: await createField(template.id, { templateRoleId: witness.id, type: "signature", fillMode: "signature", position: POSITION(0.25) }),
    guarantorName: await createField(template.id, { templateRoleId: guarantor.id, type: "full_name", fillMode: "signer_entered", position: POSITION(0.3) }),
    guarantorEmail: await createField(template.id, { templateRoleId: guarantor.id, type: "email", fillMode: "signer_entered", position: POSITION(0.35) }),
    guarantorSignature: await createField(template.id, { templateRoleId: guarantor.id, type: "signature", fillMode: "signature", position: POSITION(0.4) }),
    spouseName: await createField(template.id, { templateRoleId: spouse.id, type: "full_name", fillMode: "signer_entered", position: POSITION(0.5) }),
    spouseSignature: await createField(template.id, { templateRoleId: spouse.id, type: "signature", fillMode: "signature", position: POSITION(0.55) }),
  };
  expect((await templateRules(prisma, template.id)).blockers).toEqual([]);
  await publishTestTemplate(template.id);
  return { template, f };
}

async function openEnvelope() {
  const investor = await createApprovedInvestor({ fullName: "Amara Okafor" });
  const headers = authHeaderFor(investor.user.id, { roles: ["investor"] });
  expect((await request(app).patch("/investors/me/agreement-profile").set(headers).send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" })).status).toBe(200);
  await ensureValidatedAccount(investor.user.id, TEST_BANK_ACCOUNT);
  const pkg = await createPublishedPackageWithAllocations();
  const committed = await request(app).post("/investments").set(headers).send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true });
  expect(committed.status).toBe(201);
  const started = await request(app).post(`/esign/investments/${committed.body.investment.id}/envelope`).set(headers);
  expect(started.status).toBe(200);
  return { headers, envelopeId: started.body.envelope.id as string, start: started.body };
}

describe("signing with other signers", () => {
  it("the envelope lists every other signer in order with the question to ask; each field names its signer", async () => {
    const { f } = await threeSignerTemplate();
    const { start } = await openEnvelope();
    expect(start.signers).toEqual([
      { key: "witness", label: "Witness", required: false, signingOrder: 2, prompt: "Do you have a Witness?" },
      { key: "guarantor", label: "Guarantor", required: true, signingOrder: 3, prompt: "Do you have a Guarantor?" },
      { key: "spouse", label: "Spouse", required: false, signingOrder: 4, prompt: "Do you have a Spouse?" },
    ]);
    const byId = new Map((start.fields as { id: string; signerKey: string; templateRoleKey: string }[]).map((x) => [x.id, x]));
    expect(byId.get(f.guarantorName.id)).toMatchObject({ signerKey: "guarantor", templateRoleKey: "additional" });
    expect(byId.get(f.witnessName.id)).toMatchObject({ signerKey: "witness" });
    expect(byId.get(f.investorSignature.id)).toMatchObject({ signerKey: "investor", templateRoleKey: "investor" });
  });

  it("a required signer must be present, keys must be the agreement's, and presentRoles and witnessPresent must agree", async () => {
    const { f } = await threeSignerTemplate();
    const { headers, envelopeId } = await openEnvelope();
    const sign = (body: Record<string, unknown>) => request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers).send({ values: [{ fieldId: f.investorSignature.id, signature: { method: "typed", text: "Amara Okafor" } }], ...body });

    const oldApp = await sign({ witnessPresent: false });
    expect(oldApp.status).toBe(422);
    expect(oldApp.body.error).toMatchObject({ code: "ROLE_REQUIRED", details: { roles: ["guarantor"] } });
    expect(oldApp.body.error.message).toContain("Guarantor");
    expect((await sign({ presentRoles: ["spouse"] })).body.error.code).toBe("ROLE_REQUIRED");
    expect((await sign({ presentRoles: ["guarantor", "uncle"] })).body.error).toMatchObject({ code: "ROLE_UNKNOWN", details: { roles: ["uncle"] } });
    expect((await sign({ presentRoles: ["guarantor", "investor"] })).body.error.code).toBe("ROLE_UNKNOWN");
    expect((await sign({ presentRoles: ["guarantor", "witness"], witnessPresent: false })).body.error.code).toBe("PRESENT_ROLES_CONFLICT");
    // Present, but their boxes are empty: the required-fields check names them.
    const empty = await sign({ presentRoles: ["guarantor"] });
    expect(empty.status).toBe(422);
    expect(empty.body.error.details.missing.map((m: { fieldId: string }) => m.fieldId).sort()).toEqual([f.guarantorName.id, f.guarantorEmail.id, f.guarantorSignature.id].sort());
    expect((await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } })).status).toBe("pending");
  });

  it("records one recipient per signer present, skips the ones who aren't, and the certificate names each", async () => {
    const { f } = await threeSignerTemplate();
    const { headers, envelopeId } = await openEnvelope();
    const signed = await request(app)
      .post(`/esign/envelopes/${envelopeId}/sign`)
      .set(headers)
      .send({
        presentRoles: ["guarantor", "witness"],
        values: [
          { fieldId: f.investorSignature.id, signature: { method: "typed", text: "Amara Okafor" } },
          { fieldId: f.witnessName.id, value: "Alex Witness" },
          { fieldId: f.witnessSignature.id, signature: { method: "typed", text: "Alex Witness" } },
          { fieldId: f.guarantorName.id, value: "Grace Guarantor" },
          { fieldId: f.guarantorEmail.id, value: "Grace@Example.com" },
          { fieldId: f.guarantorSignature.id, signature: { method: "typed", text: "Grace Guarantor" } },
          // The spouse said no: their boxes are ignored.
          { fieldId: f.spouseName.id, value: "Not Signing" },
        ],
      });
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect(signed.body.recipients.map((r: { role: string }) => r.role)).toEqual(["investor", "witness", "guarantor"]);

    const recipients = await prisma.esignRecipient.findMany({ where: { envelopeId }, orderBy: { signingOrder: "asc" } });
    expect(recipients.map((r) => [r.role, r.displayName, r.email, r.userId === null, r.signingOrder])).toEqual([
      ["investor", "Amara Okafor", expect.any(String), false, 1],
      ["witness", "Alex Witness", null, true, 2],
      ["guarantor", "Grace Guarantor", "grace@example.com", true, 3],
    ]);
    const guarantorRecipient = recipients.find((r) => r.role === "guarantor")!;
    const values = await prisma.esignFieldValue.findMany({ where: { envelopeId }, include: { signature: true } });
    expect(values.find((v) => v.fieldId === f.guarantorSignature.id)).toMatchObject({ recipientId: guarantorRecipient.id, signature: { userId: null, typedText: "Grace Guarantor" } });
    expect(values.some((v) => v.fieldId === f.spouseName.id)).toBe(false);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "esign_completed" } });
    expect(JSON.parse(String(audit.details))).toMatchObject({ witnessPresent: true, signers: ["witness", "guarantor"] });

    expect(await generateSigningCertificate(envelopeId)).toBe("created");
    const row = await prisma.statement.findUniqueOrThrow({ where: { envelopeId } });
    const text = (await extractPdfText(await getObjectBytes(row.fileKey))).join("\n");
    expect(text).toContain("Yes – Alex Witness, in the same signing session");
    expect(text).toContain("Yes – Grace Guarantor, in the same signing session");
    expect(text).toMatch(/Spouse\s*\n?\s*No/);
    expect(text).not.toContain("grace@example.com");
  });

  it("an agreement made before named signers still signs with witnessPresent, and its older witness is always optional", async () => {
    // Published first, then a witness row written the old way (role_key witness, no key) - as on every version published before.
    const template = await createTestTemplate({ name: "older_agreement", displayName: "Older Agreement" });
    const investor = await createRole(template.id, "investor");
    const witness = await createRole(template.id, "witness", { required: true });
    expect(witness).toMatchObject({ roleKey: "witness", key: null, required: true });
    const investorSignature = await createField(template.id, { templateRoleId: investor.id, type: "signature", fillMode: "signature", position: POSITION(0.1) });
    const witnessName = await createField(template.id, { templateRoleId: witness.id, type: "full_name", fillMode: "signer_entered", position: POSITION(0.2) });
    const pkg = await createPublishedPackageWithAllocations();
    await prisma.packageAgreementTemplate.create({ data: { packageId: pkg.package.id, templateName: "older_agreement", assignedBy: investor.id, assignedAt: new Date() } });

    const person = await createApprovedInvestor();
    const headers = authHeaderFor(person.user.id, { roles: ["investor"] });
    expect((await request(app).patch("/investors/me/agreement-profile").set(headers).send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" })).status).toBe(200);
    await ensureValidatedAccount(person.user.id, TEST_BANK_ACCOUNT);
    const open = async () => {
      const committed = await request(app).post("/investments").set(headers).send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true });
      return (await request(app).post(`/esign/investments/${committed.body.investment.id}/envelope`).set(headers)).body;
    };

    const alone = await open();
    expect(alone.signers).toEqual([{ key: "witness", label: "Witness", required: false, signingOrder: null, prompt: "Do you have a Witness?" }]);
    const signedAlone = await request(app).post(`/esign/envelopes/${alone.envelope.id}/sign`).set(headers).send({ witnessPresent: false, values: [{ fieldId: investorSignature.id, signature: { method: "typed", text: "Me" } }] });
    expect(signedAlone.status, JSON.stringify(signedAlone.body)).toBe(200);
    expect(signedAlone.body.recipients).toHaveLength(1);

    const withWitness = await open();
    const signedWith = await request(app)
      .post(`/esign/envelopes/${withWitness.envelope.id}/sign`)
      .set(headers)
      .send({ witnessPresent: true, values: [{ fieldId: investorSignature.id, signature: { method: "typed", text: "Me" } }, { fieldId: witnessName.id, value: "Old Style Witness" }] });
    expect(signedWith.status, JSON.stringify(signedWith.body)).toBe(200);
    expect(await prisma.esignRecipient.findFirstOrThrow({ where: { envelopeId: withWitness.envelope.id, role: "witness" } })).toMatchObject({ displayName: "Old Style Witness" });
  });
});

describe("the investor portal's contract (the mobile app generates from it)", () => {
  it("carries signers, presentRoles, the new error codes, and witnessPresent marked deprecated", () => {
    const doc = openApiDocumentFor("investor") as { paths: Record<string, Record<string, unknown>>; components: { schemas: Record<string, unknown> } };
    const text = JSON.stringify(doc);
    expect(doc.components.schemas).toHaveProperty("EsignSigner");
    const sign = JSON.stringify(doc.paths["/esign/envelopes/{envelopeId}/sign"]);
    expect(sign).toContain("presentRoles");
    expect(sign).toMatch(/witnessPresent[^}]*Deprecated/);
    for (const code of ["ROLE_REQUIRED", "ROLE_UNKNOWN", "PRESENT_ROLES_CONFLICT", "NAME_NOT_LATIN"]) expect(sign).toContain(code);
    expect(text).toContain("signerKey");
    // Additive: the field still names its kind of signer as before.
    expect(text).toContain("templateRoleKey");
  });
});

describe("the builder preview, per signer", () => {
  async function previewText(admin: TestAdmin, id: string, body: Record<string, unknown>) {
    const res = await request(app).post(`/admin/esign/templates/${id}/preview`).set(admin.headers).send(body);
    expect(res.status).toBe(200);
    return (await extractPdfText(res.body as Buffer)).join(" ");
  }

  it("shows the required signers always, the optional ones asked for (or all), each as their own sample person", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template } = await threeSignerTemplate();
    // In signing order: witness John Smith, guarantor Fatima Khan, spouse David Chen.
    const none = await previewText(admin, template.id, {});
    expect(none).toContain("Fatima Khan");
    expect(none).not.toContain("John Smith");
    expect(none).not.toContain("David Chen");
    const spouse = await previewText(admin, template.id, { presentRoles: ["spouse"] });
    expect(spouse).toContain("David Chen");
    expect(spouse).not.toContain("John Smith");
    const all = await previewText(admin, template.id, { presentRoles: "all" });
    for (const name of ["John Smith", "Fatima Khan", "David Chen"]) expect(all).toContain(name);
    expect(await previewText(admin, template.id, { witness: true })).toContain("John Smith");
  });
});
