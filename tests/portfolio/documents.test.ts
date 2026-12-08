import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { JPEG_BYTES, PDF_BYTES, PNG_BYTES } from "../helpers/uploads";
import { putObject } from "../../src/lib/s3";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor } from "../factories/users";
import { createTestInvestment } from "../factories/investments";
import { createTestTemplate, buildSyntheticPdfBytes } from "../factories/esign";
import { createReturnsPackage } from "../factories/returns";

// The investor's signed agreements, listed per investment with a download that works at any time and only for the owner.

const asInvestor = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });

async function signedInvestment(options: { countersigned?: boolean } = {}) {
  const { pkg } = await createReturnsPackage();
  const investor = await createApprovedInvestor({ fullName: "Amara Okafor" });
  const investment = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, status: "active" });
  const template = await createTestTemplate({ name: `Agreement ${randomUUID()}`, activate: false });

  const envelopeId = randomUUID();
  const signedBytes = await buildSyntheticPdfBytes(3);
  const finalKey = `esign/envelopes/${envelopeId}/signed.pdf`;
  await putObject(finalKey, signedBytes, "application/pdf");
  await prisma.esignEnvelope.create({ data: { id: envelopeId, templateId: template.id, investmentId: investment.id, status: "completed", finalPdfUrl: finalKey, documentHash: "h", completedDate: new Date("2026-02-03T10:00:00Z"), createdAt: new Date("2026-02-03T09:00:00Z") } });

  let scanId: string | null = null;
  let scanBytes: Buffer | null = null;
  if (options.countersigned) {
    scanBytes = await buildSyntheticPdfBytes(2);
    const scanKey = `kyc/test-countersigned-${randomUUID()}.pdf`;
    await putObject(scanKey, scanBytes, "application/pdf");
    const scan = await prisma.document.create({ data: { userId: investor.user.id, investmentId: investment.id, type: "agreement", url: scanKey, signed: true, createdAt: new Date("2026-02-10T10:00:00Z") } });
    scanId = scan.id;
  }
  return { investor, investment, envelopeId, signedBytes, scanId, scanBytes };
}

const bytesOf = async (url: string) => Buffer.from(await (await fetch(url)).arrayBuffer());

describe("documents: agreements", () => {
  it("lists every signed agreement and the countersigned scan, newest first, with no file location", async () => {
    const a = await signedInvestment({ countersigned: true });
    // an agreement not yet signed, and an uploaded file that is not a countersignature, are not documents
    const template = await createTestTemplate({ name: `Another ${randomUUID()}`, activate: false });
    await prisma.esignEnvelope.create({ data: { templateId: template.id, investmentId: a.investment.id, status: "pending", createdAt: new Date() } });
    await prisma.document.create({ data: { userId: a.investor.user.id, investmentId: a.investment.id, type: "certificate", url: "kyc/x.pdf", signed: true, createdAt: new Date() } });

    const res = await request(app).get("/documents").set(asInvestor(a.investor.user.id));
    expect(res.status).toBe(200);
    expect(res.body.documents).toEqual([
      { kind: "countersigned_agreement", id: a.scanId, title: "Countersigned investment agreement", investmentId: a.investment.id, internalRef: a.investment.internalRef, date: "2026-02-10", periodStart: null, periodEnd: null, corrected: false, replacesIssuedOn: null, signingCertificateId: null, periodNumber: null, yearNumber: null },
      { kind: "agreement", id: a.envelopeId, title: "Signed investment agreement", investmentId: a.investment.id, internalRef: a.investment.internalRef, date: "2026-02-03", periodStart: null, periodEnd: null, corrected: false, replacesIssuedOn: null, signingCertificateId: null, periodNumber: null, yearNumber: null },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/esign\/|kyc\/|\.pdf/);
  });

  it("downloads each through a link of under a minute, and still does once the investment is over", async () => {
    const a = await signedInvestment({ countersigned: true });
    await prisma.investment.update({ where: { id: a.investment.id }, data: { status: "cancelled" } }); // "at any time"
    const headers = asInvestor(a.investor.user.id);

    const agreement = await request(app).get(`/documents/agreement/${a.envelopeId}/download`).set(headers);
    expect(agreement.status).toBe(200);
    expect(agreement.headers["cache-control"]).toBe("private, no-store");
    expect(agreement.body).toMatchObject({ expiresInSeconds: 60, filename: `Investment-Portal-agreement-${a.investment.internalRef}.pdf` });
    expect(new URL(agreement.body.url).searchParams.get("X-Amz-Expires")).toBe("60");
    expect((await bytesOf(agreement.body.url)).equals(a.signedBytes)).toBe(true);

    const scan = await request(app).get(`/documents/countersigned_agreement/${a.scanId}/download`).set(headers);
    expect(scan.status).toBe(200);
    expect((await bytesOf(scan.body.url)).equals(a.scanBytes!)).toBe(true);
  });
});

describe("documents: countersigned scan content type", () => {
  it("serves a scan as what it really is (PDF, JPEG or PNG) and names the file to match", async () => {
    for (const [type, extension, bytes] of [
      ["application/pdf", "pdf", PDF_BYTES()],
      ["image/jpeg", "jpg", JPEG_BYTES()],
      ["image/png", "png", PNG_BYTES()],
    ] as const) {
      const a = await signedInvestment({ countersigned: true });
      const key = `kyc/test-scan-${randomUUID()}.${extension}`;
      await putObject(key, bytes, type);
      await prisma.document.update({ where: { id: a.scanId! }, data: { url: key } });
      const res = await request(app).get(`/documents/countersigned_agreement/${a.scanId}/download`).set(asInvestor(a.investor.user.id));
      expect(res.status).toBe(200);
      expect(res.body.filename).toBe(`Investment-Portal-countersigned-agreement-${a.investment.internalRef}.${extension}`);
      const served = await fetch(res.body.url);
      expect(served.headers.get("content-type")).toBe(type);
      expect(served.headers.get("content-disposition")).toContain(`.${extension}`);
      expect(Buffer.from(await served.arrayBuffer()).equals(bytes)).toBe(true);
    }
  });
});

describe("documents: ownership", () => {
  it("another investor, a made-up id, the wrong kind and no session all fail, the first two identically", async () => {
    const a = await signedInvestment({ countersigned: true });
    const other = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    const mine = asInvestor(a.investor.user.id);
    const theirs = asInvestor(other.user.id);

    for (const [kind, id] of [["agreement", a.envelopeId], ["countersigned_agreement", a.scanId]] as const) {
      const stranger = await request(app).get(`/documents/${kind}/${id}/download`).set(theirs);
      const invented = await request(app).get(`/documents/${kind}/00000000-0000-4000-8000-000000000000/download`).set(theirs);
      expect(stranger.status, kind).toBe(404);
      expect(stranger.body, kind).toEqual(invented.body);
      expect((await request(app).get(`/documents/${kind}/${id}/download`)).status, kind).toBe(401);
    }
    // an id under the wrong kind is just as missing, for its owner too
    expect((await request(app).get(`/documents/countersigned_agreement/${a.envelopeId}/download`).set(mine)).status).toBe(404);
    expect((await request(app).get(`/documents/agreement/${a.scanId}/download`).set(mine)).status).toBe(404);
    expect((await request(app).get(`/documents/payout_advice/${a.envelopeId}/download`).set(mine)).status).toBe(404);
    expect((await request(app).get("/documents").set(theirs)).body).toEqual({ documents: [] });
  });

  it("a countersigned scan is the owner's only when it belongs to their investment and their account", async () => {
    const a = await signedInvestment({ countersigned: true });
    const other = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    // a document row filed under the other user but pointing at A's investment is not shown to either of them
    await prisma.document.update({ where: { id: a.scanId! }, data: { userId: other.user.id } });
    expect((await request(app).get(`/documents/countersigned_agreement/${a.scanId}/download`).set(asInvestor(other.user.id))).status).toBe(404);
    expect((await request(app).get(`/documents/countersigned_agreement/${a.scanId}/download`).set(asInvestor(a.investor.user.id))).status).toBe(404);
  });
});
