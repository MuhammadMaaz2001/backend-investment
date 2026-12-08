import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject, putObject } from "../../src/lib/s3";
import { assertSafeObjectKey, matchesMagicBytes, setMalwareScanner, verifyUploadedObject } from "../../src/uploads/verify";
import { KYC_ALLOWED_MIME_TYPES, KYC_MAX_FILE_SIZE_BYTES } from "../../src/config/constants";
import * as investmentsService from "../../src/investments/service";
import { createAdmin, createApprovedInvestor, createUser } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createSignableTemplate } from "../factories/esign";
import { ensureValidatedAccount, TEST_BANK_ACCOUNT } from "../factories/bank";
import { authHeaderFor } from "../helpers/auth";
import { JPEG_BYTES, PDF_BYTES, PNG_BYTES, storeSample, WEBP_BYTES } from "../helpers/uploads";

// M9 - an upload is checked on the server when it is registered: key shape, existence, size, content type and what the file's
// first bytes say it is. A refused upload is deleted. A malware scanner can be plugged in; none is installed.

afterEach(() => setMalwareScanner(null));

const kycHeaders = (userId: string) => authHeaderFor(userId);
const adminHeaders = (userId: string) => authHeaderFor(userId, { roles: ["admin"] });

async function registerKyc(userId: string, objectKey: string) {
  return request(app).post("/kyc/documents").set(kycHeaders(userId)).send({ objectKey, documentType: "passport", category: "identity", ownerType: "applicant" });
}

async function presignKyc(userId: string, mimeType = "application/pdf") {
  const res = await request(app).post("/kyc/documents/presign").set(kycHeaders(userId)).send({ documentType: "passport", category: "identity", ownerType: "applicant", fileName: "id.pdf", mimeType, sizeBytes: 500 });
  expect(res.status).toBe(200);
  return res.body.objectKey as string;
}

describe("key shape", () => {
  it("refuses '..', backslashes, control characters, leading slashes and empty or oversized keys", () => {
    for (const bad of ["kyc/a/../b.pdf", "kyc\\a\\b.pdf", "kyc/a/b\u0000.pdf", "kyc/a/b\n.pdf", "kyc/a/b\u007f.pdf", "/kyc/a/b.pdf", "", "k".repeat(1025)]) {
      expect(() => assertSafeObjectKey(bad), JSON.stringify(bad)).toThrow(/Invalid object key/);
    }
    expect(() => assertSafeObjectKey("kyc/0a1b/applicant/identity/5f2c-my.passport.pdf")).not.toThrow();
  });

  it("magic bytes: PDF, JPEG, PNG and WebP must begin as they say; other types are not judged by content", () => {
    expect(matchesMagicBytes("application/pdf", PDF_BYTES())).toBe(true);
    expect(matchesMagicBytes("application/pdf", PNG_BYTES())).toBe(false);
    expect(matchesMagicBytes("image/jpeg", JPEG_BYTES())).toBe(true);
    expect(matchesMagicBytes("image/jpeg", Buffer.from("<html>"))).toBe(false);
    expect(matchesMagicBytes("image/png", PNG_BYTES())).toBe(true);
    expect(matchesMagicBytes("image/png", JPEG_BYTES())).toBe(false);
    expect(matchesMagicBytes("image/webp", WEBP_BYTES())).toBe(true);
    expect(matchesMagicBytes("video/mp4", Buffer.from("anything"))).toBe(true);
  });

  it("magic bytes: WebP needs both RIFF at byte 0 and WEBP at byte 8", () => {
    expect(matchesMagicBytes("image/webp", PNG_BYTES())).toBe(false);
    expect(matchesMagicBytes("image/webp", Buffer.from("RIFF\xcc\0\0\0WAVEfmt ", "latin1")), "another RIFF format").toBe(false);
    expect(matchesMagicBytes("image/webp", Buffer.from("JUNK\xcc\0\0\0WEBPVP8 ", "latin1")), "no RIFF").toBe(false);
    expect(matchesMagicBytes("image/webp", Buffer.from("RIFFWEBP\xcc\0\0\0VP8 ", "latin1")), "WEBP at the wrong offset").toBe(false);
    expect(matchesMagicBytes("image/webp", Buffer.from("RIFF\xcc\0\0\0WEB", "latin1")), "cut short").toBe(false);
    expect(matchesMagicBytes("image/webp", Buffer.alloc(0)), "nothing").toBe(false);
  });
});

describe("a stored WebP", () => {
  const rules = { allowedMimeTypes: ["image/webp"], maxBytes: 1024 };

  it("is accepted and kept when it is a real one", async () => {
    const key = "uploads-test/real.webp";
    await putObject(key, WEBP_BYTES(), "image/webp");
    await expect(verifyUploadedObject(key, rules)).resolves.toMatchObject({ contentType: "image/webp" });
    expect(await headObject(key)).not.toBeNull();
  });

  it("is refused and deleted when it is something else declared as image/webp", async () => {
    const key = "uploads-test/not-really.webp";
    await putObject(key, PNG_BYTES(), "image/webp");
    await expect(verifyUploadedObject(key, rules)).rejects.toThrow(/do not match/);
    expect(await headObject(key)).toBeNull();
  });
});

describe("KYC document register", () => {
  it("accepts a real file of an allowed type", async () => {
    const { user } = await createUser();
    const key = await presignKyc(user.id);
    await storeSample(key, "application/pdf");
    expect((await registerKyc(user.id, key)).status).toBe(201);
  });

  it("refuses a key with path tricks, even under the investor's own folder", async () => {
    const { user, investorProfile } = await createUser();
    for (const key of [`kyc/${investorProfile.id}/../${investorProfile.id}/x.pdf`, `kyc/${investorProfile.id}/a\\b.pdf`, `kyc/${investorProfile.id}/a\u0001.pdf`]) {
      expect((await registerKyc(user.id, key)).status, key).toBe(400);
    }
    expect(await prisma.kycDocument.count()).toBe(0);
  });

  it("refuses an upload that was never made", async () => {
    const { user } = await createUser();
    const key = await presignKyc(user.id);
    const res = await registerKyc(user.id, key);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/not found/i);
  });

  it("refuses and deletes a file whose contents are not what its type says", async () => {
    const { user } = await createUser();
    const key = await presignKyc(user.id);
    await putObject(key, Buffer.from("this is plain text, not a PDF at all"), "application/pdf");
    const res = await registerKyc(user.id, key);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/do not match/i);
    expect(await headObject(key)).toBeNull();
    expect(await prisma.kycDocument.count()).toBe(0);
  });

  it("refuses and deletes a file stored with a type that is not allowed", async () => {
    const { user } = await createUser();
    const key = await presignKyc(user.id);
    await putObject(key, PDF_BYTES(), "text/html");
    const res = await registerKyc(user.id, key);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/type is not allowed/i);
    expect(await headObject(key)).toBeNull();
  });

  it("refuses and deletes a file over the size limit, and an empty one", async () => {
    const { user } = await createUser();
    const big = await presignKyc(user.id);
    await putObject(big, Buffer.concat([PDF_BYTES(), Buffer.alloc(KYC_MAX_FILE_SIZE_BYTES)]), "application/pdf");
    const tooBig = await registerKyc(user.id, big);
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error.message).toMatch(/too large/i);
    expect(await headObject(big)).toBeNull();

    const empty = await presignKyc(user.id);
    await putObject(empty, Buffer.alloc(0), "application/pdf");
    expect((await registerKyc(user.id, empty)).status).toBe(400);
    expect(await headObject(empty)).toBeNull();
  });
});

describe("e-sign registrations", () => {
  async function committed(investorUserId: string) {
    const pkg = await createPublishedPackageWithAllocations();
    const { investment } = await investmentsService.commit(investorUserId, { packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly" as never, professionalDeclarationAccepted: true, disclaimerAccepted: true });
    return investment;
  }

  it("a countersignature must sit in its own investment's folder and be a real file", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: investor } = await createApprovedInvestor();
    const investment = await committed(investor.id);
    const url = `/admin/esign/investments/${investment.id}/countersignature`;

    const other = "agreements/00000000-0000-0000-0000-000000000000/countersigned/x.pdf";
    await storeSample(other, "application/pdf");
    expect((await request(app).post(url).set(adminHeaders(admin.id)).send({ objectKey: other })).status).toBe(400);
    expect((await request(app).post(url).set(adminHeaders(admin.id)).send({ objectKey: `agreements/${investment.id}/countersigned/../../x.pdf` })).status).toBe(400);

    const presign = await request(app).post(`${url}/presign`).set(adminHeaders(admin.id)).send({ fileName: "s.pdf", mimeType: "application/pdf", sizeBytes: 100 });
    await putObject(presign.body.objectKey, Buffer.from("not a pdf"), "application/pdf");
    expect((await request(app).post(url).set(adminHeaders(admin.id)).send({ objectKey: presign.body.objectKey })).status).toBe(400);
    expect(await headObject(presign.body.objectKey)).toBeNull();
    expect(await prisma.document.count({ where: { investmentId: investment.id } })).toBe(0);
  });

  it("a template must be a real PDF under the template folder", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    await storeSample("elsewhere/t.pdf", "application/pdf");
    expect((await request(app).post("/admin/esign/templates").set(adminHeaders(admin.id)).send({ name: "t", objectKey: "elsewhere/t.pdf" })).status).toBe(400);
    const key = "esign/templates/not-really.pdf";
    await putObject(key, PNG_BYTES(), "application/pdf");
    expect((await request(app).post("/admin/esign/templates").set(adminHeaders(admin.id)).send({ name: "t", objectKey: key })).status).toBe(400);
    expect(await headObject(key)).toBeNull();
  });

  it("a drawn signature must be a real PNG in this envelope's folder", async () => {
    const { user } = await createApprovedInvestor();
    await request(app).patch("/investors/me/agreement-profile").set(authHeaderFor(user.id)).send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" });
    await ensureValidatedAccount(user.id, TEST_BANK_ACCOUNT);
    const investment = await committed(user.id);
    const { fields } = await createSignableTemplate();
    const started = await request(app).post(`/esign/investments/${investment.id}/envelope`).set(authHeaderFor(user.id));
    expect(started.status).toBe(200);
    const envelopeId = started.body.envelope.id as string;

    const sign = (objectKey: string) =>
      request(app)
        .post(`/esign/envelopes/${envelopeId}/sign`)
        .set(authHeaderFor(user.id))
        .send({
          witnessPresent: false,
          values: [
            { fieldId: fields.confirm.id, value: "true" },
            { fieldId: fields.choice.id, value: "email" },
            { fieldId: fields.investorSignature.id, signature: { method: "drawn", objectKey } },
          ],
        });

    expect((await sign(`esign/signatures/${envelopeId}/../other/x.png`)).status).toBe(400);

    const notPng = `esign/signatures/${envelopeId}/fake.png`;
    await putObject(notPng, Buffer.from("GIF89a-not-a-png"), "image/png");
    const refused = await sign(notPng);
    expect(refused.status).toBe(400);
    expect(await headObject(notPng)).toBeNull();

    const wrongType = `esign/signatures/${envelopeId}/typed.png`;
    await putObject(wrongType, PNG_BYTES(), "image/svg+xml");
    expect((await sign(wrongType)).status).toBe(400);
  });
});

describe("malware scan hook", () => {
  it("passes everything when no scanner is installed, and honours a scanner's verdict", async () => {
    const { user } = await createUser();
    const rules = { allowedMimeTypes: KYC_ALLOWED_MIME_TYPES, maxBytes: KYC_MAX_FILE_SIZE_BYTES };

    const clean = await presignKyc(user.id);
    await storeSample(clean, "application/pdf");
    await expect(verifyUploadedObject(clean, rules)).resolves.toMatchObject({ contentType: "application/pdf" });

    const calls: string[] = [];
    setMalwareScanner({ scan: async ({ key }) => (calls.push(key), "clean") });
    await expect(verifyUploadedObject(clean, rules)).resolves.toBeDefined();
    expect(calls).toEqual([clean]);

    setMalwareScanner({ scan: async () => "infected" });
    await expect(verifyUploadedObject(clean, rules)).rejects.toThrow(/security scan/);
    expect(await headObject(clean)).toBeNull();

    const kept = await presignKyc(user.id);
    await storeSample(kept, "application/pdf");
    setMalwareScanner({ scan: async () => "unavailable" });
    await expect(verifyUploadedObject(kept, rules)).rejects.toThrow(/try again/);
    expect(await headObject(kept)).not.toBeNull();
  });
});
