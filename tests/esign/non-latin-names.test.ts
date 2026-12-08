import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { env } from "../../src/config/env";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createSignableTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";
import { TEST_BANK_ACCOUNT, ensureValidatedAccount } from "../factories/bank";
import { extractPdfText } from "../helpers/pdfText";

// Names outside Latin-1. Latin Extended (Turkish, Polish, ...) prints correctly in an embedded
// font; other scripts (Arabic, Urdu) are refused with a clear, actionable message BEFORE anything
// is signed, stored or hashed — never printed as question marks on a legal document.

const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function setup(fullName: string) {
  const { user, investorProfile } = await createApprovedInvestor();
  await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { fullName } });
  const headers = authHeaderFor(user.id, { roles: ["investor"] });
  await request(app)
    .patch("/investors/me/agreement-profile")
    .set(headers)
    .send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" });
  await ensureValidatedAccount(user.id, TEST_BANK_ACCOUNT);
  const pkg = await createPublishedPackageWithAllocations();
  const inv = await request(app)
    .post("/investments")
    .set(headers)
    .send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true });
  expect(inv.status).toBe(201);
  const { fields } = await createSignableTemplate();
  const env_ = await request(app).post(`/esign/investments/${inv.body.investment.id}/envelope`).set(headers);
  expect(env_.status).toBe(200);
  return { user, headers, investmentId: inv.body.investment.id as string, envelopeId: env_.body.envelope.id as string, fields };
}

async function drawnSignatureKey(headers: Record<string, string>, envelopeId: string) {
  const presign = await request(app)
    .post(`/esign/envelopes/${envelopeId}/signature-uploads/presign`)
    .set(headers)
    .send({ mimeType: "image/png", sizeBytes: TINY_PNG_BYTES.length });
  const put = await fetch(presign.body.uploadUrl, { method: "PUT", body: TINY_PNG_BYTES, headers: { "Content-Type": "image/png" } });
  expect(put.ok).toBe(true);
  return presign.body.objectKey as string;
}

type Fields = Awaited<ReturnType<typeof setup>>["fields"];
const values = (fields: Fields, signature: unknown) => [
  { fieldId: fields.confirm.id, value: "true" },
  { fieldId: fields.choice.id, value: "email" },
  { fieldId: fields.investorSignature.id, signature },
];

const sign = (s: { headers: Record<string, string>; envelopeId: string }, body: unknown) =>
  request(app).post(`/esign/envelopes/${s.envelopeId}/sign`).set(s.headers).send(body as object);

async function nothingSigned(investmentId: string, envelopeId: string) {
  const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
  expect(envelope.status).toBe("pending");
  expect(envelope.finalPdfUrl).toBeNull();
  expect(envelope.documentHash).toBeNull();
  expect((await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } })).status).toBe("draft");
  expect(await prisma.esignRecipient.count({ where: { envelopeId, status: "signed" } })).toBe(0);
  expect(await prisma.esignFieldValue.count({ where: { envelopeId } })).toBe(0);
  expect(await prisma.auditLog.count({ where: { action: "esign_completed", entityId: investmentId } })).toBe(0);
}

describe("E-sign — names with Latin Extended characters", () => {
  it("previews, signs and stores an agreement with the name printed correctly (Turkish, Polish), typed signature too", async () => {
    const s = await setup("İbrahim Şahin Łukasz");

    const preview = await request(app).get(`/esign/envelopes/${s.envelopeId}/preview`).set(s.headers).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(preview.status).toBe(200);
    expect(await extractPdfText(preview.body as Buffer)).toContain("İbrahim Şahin Łukasz");

    const res = await sign(s, { witnessPresent: false, values: values(s.fields, { method: "typed", text: "İbrahim Şahin" }) });
    expect(res.status).toBe(200);
    expect(res.body.envelope.status).toBe("completed");

    const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: s.envelopeId } });
    const signed = await extractPdfText(await getObjectBytes(envelope.finalPdfUrl!));
    expect(signed).toContain("İbrahim Şahin Łukasz"); // the merged name
    expect(signed).toContain("İbrahim Şahin"); // the typed signature
    expect(signed.join(" ")).not.toContain("?");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.investmentId } })).status).toBe("docs_signed");
  });
});

describe("E-sign — names in scripts we can't print yet (Arabic, Urdu)", () => {
  it("refuses the preview with a plain, actionable 422 — not a 500", async () => {
    const s = await setup("محمد علي");
    const res = await request(app).get(`/esign/envelopes/${s.envelopeId}/preview`).set(s.headers);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("UNSUPPORTED_CHARACTERS");
    // Every offending field is named at once — here the name and the bank account holder name.
    expect(res.body.error.details.fields).toEqual(["Investor Name", "Bank Account"]);
    expect(res.body.error.message).toContain("Investor Name");
    expect(res.body.error.message).toContain(env.SUPPORT_EMAIL);
    expect(res.body.error.message).toMatch(/Nothing has been signed/);
    expect(res.body.error.message).not.toMatch(/WinAnsi|pdf-lib|font|encode/i);
  });

  it("refuses signing before anything is signed, stored or hashed — and the investor can be helped and retry", async () => {
    const s = await setup("محمد علي");
    const key = await drawnSignatureKey(s.headers, s.envelopeId);

    const res = await sign(s, { witnessPresent: false, values: values(s.fields, { method: "drawn", objectKey: key }) });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("UNSUPPORTED_CHARACTERS");
    await nothingSigned(s.investmentId, s.envelopeId);

    // Once the name on file is something we can print, the very same envelope signs normally.
    const investor = await prisma.investorProfile.findFirstOrThrow({ where: { userId: s.user.id } });
    await prisma.investorProfile.update({ where: { id: investor.id }, data: { fullName: "Mohammed Ali" } });
    await prisma.investingAccount.updateMany({ where: { investorId: investor.id }, data: { legalName: "Mohammed Ali" } });
    const retry = await sign(s, { witnessPresent: false, values: values(s.fields, { method: "drawn", objectKey: key }) });
    expect(retry.status).toBe(200);
  });

  it("a typed signature in Arabic is refused with the hint to draw it instead; drawing works", async () => {
    const s = await setup("Mohammed Ali");

    const typed = await sign(s, { witnessPresent: false, values: values(s.fields, { method: "typed", text: "محمد علي" }) });
    expect(typed.status).toBe(422);
    expect(typed.body.error.details.fields).toEqual(["Your typed signature"]);
    expect(typed.body.error.message).toMatch(/draw your signature instead/i);
    await nothingSigned(s.investmentId, s.envelopeId);

    const key = await drawnSignatureKey(s.headers, s.envelopeId);
    const drawn = await sign(s, { witnessPresent: false, values: values(s.fields, { method: "drawn", objectKey: key }) });
    expect(drawn.status).toBe(200);
  });

  it("a witness name in Arabic is refused before printing: a typed name is Latin-only (NAME_NOT_LATIN)", async () => {
    const s = await setup("Mohammed Ali");
    const key = await drawnSignatureKey(s.headers, s.envelopeId);
    const res = await sign(s, {
      witnessPresent: true,
      values: [
        ...values(s.fields, { method: "drawn", objectKey: key }),
        { fieldId: s.fields.witnessName.id, value: "شاهد" },
        { fieldId: s.fields.witnessSignature.id, signature: { method: "typed", text: "Alex Witness" } },
      ],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("NAME_NOT_LATIN");
    expect(res.body.error.details).toMatchObject({ fieldId: s.fields.witnessName.id });
    await nothingSigned(s.investmentId, s.envelopeId);
  });
});
