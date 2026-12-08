import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createApprovedBusinessInvestor, createApprovedInvestor, createUser } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createField, createRole, createSignableTemplate, createTestTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";
import { TEST_BANK_ACCOUNT, ensureValidatedAccount } from "../factories/bank";
import { EsignRoleKey } from "../../src/generated/prisma/client";

// 1x1 transparent PNG — a real, tiny, valid image so pdf-lib's embedPng genuinely succeeds.
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function investorHeaders(userId: string) {
  return authHeaderFor(userId, { roles: ["investor"] });
}

async function commitDraftInvestment(userId: string, principal = "50000.00") {
  const pkg = await createPublishedPackageWithAllocations();
  const res = await request(app)
    .post("/investments")
    .set(investorHeaders(userId))
    .send({
      packageId: pkg.package.id,
      principal,
      payoutFrequency: "yearly",
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
    });
  expect(res.status).toBe(201);
  return res.body.investment as { id: string; status: string };
}

async function saveBankAndIdentity(userId: string) {
  const res = await request(app)
    .patch("/investors/me/agreement-profile")
    .set(investorHeaders(userId))
    .send({
      identityDocumentType: "passport",
      identityDocumentNumber: "P1234567",
    });
  expect(res.status).toBe(200);
  await ensureValidatedAccount(userId, TEST_BANK_ACCOUNT);
}

async function startEnvelope(userId: string, investmentId: string) {
  const res = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(investorHeaders(userId));
  expect(res.status).toBe(200);
  return res.body as { envelope: { id: string; status: string }; fields: unknown[] };
}

async function uploadDrawnSignature(userId: string, envelopeId: string): Promise<string> {
  const presignRes = await request(app)
    .post(`/esign/envelopes/${envelopeId}/signature-uploads/presign`)
    .set(investorHeaders(userId))
    .send({ mimeType: "image/png", sizeBytes: TINY_PNG_BYTES.length });
  expect(presignRes.status).toBe(200);
  const { uploadUrl, objectKey } = presignRes.body;

  const putRes = await fetch(uploadUrl, {
    method: "PUT",
    body: TINY_PNG_BYTES,
    headers: { "Content-Type": "image/png" },
  });
  expect(putRes.ok).toBe(true);
  return objectKey;
}

type TemplateFields = Awaited<ReturnType<typeof createSignableTemplate>>["fields"];

function baseValues(fields: TemplateFields, investorSignature: { method: "drawn" | "typed"; objectKey?: string; text?: string }) {
  return [
    { fieldId: fields.confirm.id, value: "true" },
    { fieldId: fields.choice.id, value: "email" },
    { fieldId: fields.investorSignature.id, signature: investorSignature },
  ];
}

describe("E-sign — full signing flow", () => {
  it("individual investor signs end to end, no witness: merge fields correct, signature stamped, hash recorded, envelope completed, investment docs_signed", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();

    const { envelope } = await startEnvelope(user.id, investment.id);

    const previewRes = await request(app)
      .get(`/esign/envelopes/${envelope.id}/preview`)
      .set(investorHeaders(user.id));
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers["content-type"]).toContain("application/pdf");
    expect(Buffer.from(previewRes.body).subarray(0, 5).toString()).toBe("%PDF-");

    const objectKey = await uploadDrawnSignature(user.id, envelope.id);

    const signRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .set("User-Agent", "vitest-signing-test/1.0")
      .send({ witnessPresent: false, values: baseValues(fields, { method: "drawn", objectKey }) });

    expect(signRes.status).toBe(200);
    expect(signRes.body.envelope.status).toBe("completed");
    expect(signRes.body.envelope.documentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(signRes.body.recipients).toHaveLength(1);
    expect(signRes.body.recipients[0].status).toBe("signed");

    const updatedInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updatedInvestment.status).toBe("docs_signed");
    expect(updatedInvestment.agreementPartySnapshot).not.toBeNull();

    const investorNameValue = await prisma.esignFieldValue.findFirst({
      where: { envelopeId: envelope.id, fieldId: fields.investorName.id },
    });
    expect(investorNameValue?.value).toBe(investorProfile.fullName);

    const principalValue = await prisma.esignFieldValue.findFirst({
      where: { envelopeId: envelope.id, fieldId: fields.principal.id },
    });
    expect(principalValue?.value).toContain("50,000.00");

    // Optional auto field bound to business-only data (company.name) — null for an individual,
    // so no EsignFieldValue row is created for it at all (left blank, not an error).
    const companyValue = await prisma.esignFieldValue.findFirst({
      where: { envelopeId: envelope.id, fieldId: fields.companyName.id },
    });
    expect(companyValue).toBeNull();

    const signatureFieldValue = await prisma.esignFieldValue.findFirst({
      where: { envelopeId: envelope.id, fieldId: fields.investorSignature.id },
      include: { signature: true },
    });
    expect(signatureFieldValue?.signature?.method).toBe("drawn");
    expect(signatureFieldValue?.signature?.userId).toBe(user.id);
    expect(signatureFieldValue?.signature?.imageUrl).toBe(objectKey);

    const recipient = await prisma.esignRecipient.findFirstOrThrow({ where: { envelopeId: envelope.id, role: "investor" } });
    expect(recipient.documentHash).toBe(signRes.body.envelope.documentHash);
    expect(recipient.ipAddress).toBeTruthy();
    expect(recipient.userAgent).toBeTruthy();
    expect(recipient.displayName).toBe(investorProfile.fullName);

    const downloadRes = await request(app)
      .get(`/esign/envelopes/${envelope.id}/download`)
      .set(investorHeaders(user.id));
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.body.url).toContain("http");
  });

  it("with a witness: both signatures stamped and recorded, witness has no user account", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);

    const signRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({
        witnessPresent: true,
        values: [
          ...baseValues(fields, { method: "typed", text: "Jane Investor" }),
          { fieldId: fields.witnessName.id, value: "Alex Witness" },
          { fieldId: fields.witnessSignature.id, signature: { method: "typed", text: "Alex Witness" } },
        ],
      });

    expect(signRes.status).toBe(200);
    expect(signRes.body.recipients).toHaveLength(2);

    const witnessRecipient = await prisma.esignRecipient.findFirstOrThrow({
      where: { envelopeId: envelope.id, role: "witness" },
    });
    expect(witnessRecipient.userId).toBeNull();
    expect(witnessRecipient.email).toBeNull();
    expect(witnessRecipient.displayName).toBe("Alex Witness");
    expect(witnessRecipient.status).toBe("signed");

    const witnessSignatureValue = await prisma.esignFieldValue.findFirstOrThrow({
      where: { envelopeId: envelope.id, fieldId: fields.witnessSignature.id },
      include: { signature: true },
    });
    expect(witnessSignatureValue.signature?.userId).toBeNull();
    expect(witnessSignatureValue.signature?.method).toBe("typed");
    expect(witnessSignatureValue.signature?.typedText).toBe("Alex Witness");
  });

  it("business investor signs: company fields filled", async () => {
    const { user } = await createApprovedBusinessInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);

    const signRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Acme Signatory" }) });

    expect(signRes.status).toBe(200);

    const companyValue = await prisma.esignFieldValue.findFirstOrThrow({
      where: { envelopeId: envelope.id, fieldId: fields.companyName.id },
    });
    expect(companyValue.value).toBe("Acme Holdings Ltd");
  });

  it("the party snapshot reflects details corrected between commit and signing", async () => {
    const { user } = await createApprovedInvestor();
    // No bank details saved before commit — commit() never touches agreementPartySnapshot.
    const investment = await commitDraftInvestment(user.id);
    const before = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(before.agreementPartySnapshot).toBeNull();

    // Corrected/added AFTER commit, before signing.
    await saveBankAndIdentity(user.id);

    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);
    const signRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Jane Doe" }) });
    expect(signRes.status).toBe(200);

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    const snapshot = after.agreementPartySnapshot as { identityDocumentNumber: string; bankDetails: { legalName: string } | null };
    expect(snapshot.identityDocumentNumber).toBe("P1234567");
    expect(snapshot.bankDetails?.legalName).toBeTruthy();
  });

  it("refuses signing when a required auto field has no data yet (details.missing names it)", async () => {
    const { user } = await createApprovedInvestor();
    // The investor's own details are complete; it is the template that asks for something with no
    // data behind it (a company name, for an individual).
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { template, investorRole, fields } = await createSignableTemplate();
    const needsCompany = await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "company",
      fillMode: "auto",
      dataBinding: "company.name",
      label: "Company Name (required here)",
      page: 1,
      required: true,
    });
    const { envelope } = await startEnvelope(user.id, investment.id);

    const signRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Jane Doe" }) });

    expect(signRes.status).toBe(422);
    const missingIds = signRes.body.error.details.missing.map((m: { fieldId: string }) => m.fieldId);
    expect(missingIds).toContain(needsCompany.id);

    // Nothing was generated or persisted.
    const stillPending = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelope.id } });
    expect(stillPending.status).toBe("pending");
    const stillDraft = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(stillDraft.status).toBe("draft");
  });

  it("refuses a required signer_entered field left unanswered, and an unknown fieldId", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);

    const missingConfirmRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({
        witnessPresent: false,
        values: [
          { fieldId: fields.choice.id, value: "email" },
          { fieldId: fields.investorSignature.id, signature: { method: "typed", text: "Jane Doe" } },
        ],
      });
    expect(missingConfirmRes.status).toBe(422);

    const unknownFieldRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: false, values: [...baseValues(fields, { method: "typed", text: "Jane Doe" }), { fieldId: "00000000-0000-0000-0000-000000000000", value: "x" }] });
    expect(unknownFieldRes.status).toBe(400);
  });

  it("rejects an invalid checkbox value and an invalid dropdown choice", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);

    const badCheckbox = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({
        witnessPresent: false,
        values: [
          { fieldId: fields.confirm.id, value: "yes" },
          { fieldId: fields.choice.id, value: "email" },
          { fieldId: fields.investorSignature.id, signature: { method: "typed", text: "Jane Doe" } },
        ],
      });
    expect(badCheckbox.status).toBe(422);

    const badDropdown = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({
        witnessPresent: false,
        values: [
          { fieldId: fields.confirm.id, value: "true" },
          { fieldId: fields.choice.id, value: "carrier-pigeon" },
          { fieldId: fields.investorSignature.id, signature: { method: "typed", text: "Jane Doe" } },
        ],
      });
    expect(badDropdown.status).toBe(422);
  });

  it("refuses a witness when the template has no witness role configured", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);

    // Deliberately no witness role on this template at all.
    const template = await createTestTemplate();
    await createRole(template.id, EsignRoleKey.investor, { required: true });

    const { envelope } = await startEnvelope(user.id, investment.id);
    const res = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: true, values: [] });
    expect(res.status).toBe(400);
  });

  it("rejects a drawn signature objectKey that doesn't belong to this envelope", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);

    const res = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({
        witnessPresent: false,
        values: [
          { fieldId: fields.confirm.id, value: "true" },
          { fieldId: fields.choice.id, value: "email" },
          { fieldId: fields.investorSignature.id, signature: { method: "drawn", objectKey: "esign/signatures/some-other-envelope/x.png" } },
        ],
      });
    expect(res.status).toBe(400);
  });

  it("refuses signing twice", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);

    const body = { witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Jane Doe" }) };
    const first = await request(app).post(`/esign/envelopes/${envelope.id}/sign`).set(investorHeaders(user.id)).send(body);
    expect(first.status).toBe(200);

    const second = await request(app).post(`/esign/envelopes/${envelope.id}/sign`).set(investorHeaders(user.id)).send(body);
    expect(second.status).toBe(409);
  });

  it("refuses starting a new envelope once the investment is no longer draft", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);
    await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Jane Doe" }) })
      .expect(200);

    const res = await request(app).post(`/esign/investments/${investment.id}/envelope`).set(investorHeaders(user.id));
    expect(res.status).toBe(409);
  });

  it("refuses changing principal, payout frequency, or tenure after signing", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);
    await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Jane Doe" }) })
      .expect(200);

    const res = await request(app)
      .patch(`/investments/${investment.id}`)
      .set(investorHeaders(user.id))
      .send({ principal: "60000.00" });
    expect(res.status).toBe(409);
  });

  it("ownership: investor A cannot start, preview, sign, or download investor B's agreement", async () => {
    const { user: investorA } = await createApprovedInvestor();
    await saveBankAndIdentity(investorA.id);
    const investment = await commitDraftInvestment(investorA.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(investorA.id, investment.id);

    const { user: investorB } = await createApprovedInvestor();

    const startAsB = await request(app).post(`/esign/investments/${investment.id}/envelope`).set(investorHeaders(investorB.id));
    expect(startAsB.status).toBe(404);

    const previewAsB = await request(app).get(`/esign/envelopes/${envelope.id}/preview`).set(investorHeaders(investorB.id));
    expect(previewAsB.status).toBe(404);

    const signAsB = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(investorB.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Mallory" }) });
    expect(signAsB.status).toBe(404);

    await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(investorA.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Jane Doe" }) })
      .expect(200);

    const downloadAsB = await request(app).get(`/esign/envelopes/${envelope.id}/download`).set(investorHeaders(investorB.id));
    expect(downloadAsB.status).toBe(404);

    const downloadAsA = await request(app).get(`/esign/envelopes/${envelope.id}/download`).set(investorHeaders(investorA.id));
    expect(downloadAsA.status).toBe(200);
  });

  it("the stored document hash matches the stored PDF bytes", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    const { fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);
    const signRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Jane Doe" }) })
      .expect(200);

    const completed = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelope.id } });
    expect(completed.finalPdfUrl).toBeTruthy();

    const { getObjectBytes } = await import("../../src/lib/s3");
    const { hashPdfBytes } = await import("../../src/esign/pdf");
    const bytes = await getObjectBytes(completed.finalPdfUrl!);
    expect(hashPdfBytes(bytes)).toBe(completed.documentHash);
    expect(hashPdfBytes(bytes)).toBe(signRes.body.envelope.documentHash);
  });

  it("a template replaced after signing does not change what the existing envelope recorded", async () => {
    const { user } = await createApprovedInvestor();
    await saveBankAndIdentity(user.id);
    const investment = await commitDraftInvestment(user.id);
    // Uses the default (PRIMARY_AGREEMENT_TEMPLATE_NAME) so startEnvelope actually picks it up.
    const { template: v1, fields } = await createSignableTemplate();
    const { envelope } = await startEnvelope(user.id, investment.id);

    await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders(user.id))
      .send({ witnessPresent: false, values: baseValues(fields, { method: "typed", text: "Jane Doe" }) })
      .expect(200);

    const signedEnvelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelope.id } });
    expect(signedEnvelope.templateId).toBe(v1.id);
    const hashBeforeNewVersion = signedEnvelope.documentHash;

    // A new version of the SAME template name is uploaded and activated afterward.
    const v2 = await createTestTemplate({ name: v1.name });
    expect(v2.version).toBe(v1.version + 1);
    const reloadedV1 = await prisma.esignTemplate.findUniqueOrThrow({ where: { id: v1.id } });
    expect(reloadedV1.status).toBe("archived");

    const stillSignedEnvelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelope.id } });
    expect(stillSignedEnvelope.templateId).toBe(v1.id);
    expect(stillSignedEnvelope.documentHash).toBe(hashBeforeNewVersion);
  });

  it("no active template configured refuses to start an envelope", async () => {
    const { user } = await createApprovedInvestor();
    const investment = await commitDraftInvestment(user.id);
    // No createSignableTemplate() call in this test — nothing active for master_investment_agreement.
    const res = await request(app).post(`/esign/investments/${investment.id}/envelope`).set(investorHeaders(user.id));
    expect(res.status).toBe(409);
  });
});
