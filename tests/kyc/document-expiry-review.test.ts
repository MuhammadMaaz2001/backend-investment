import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject } from "../../src/lib/s3";
import { addDaysUtc, isoDay, todayUtc } from "../../src/commissions/dates";
import { KycDocCategory, KycDocOwnerType, KycDocumentType } from "../../src/generated/prisma/client";
import { createAdmin, createApprovedInvestor, createUser } from "../factories/users";
import { createBusinessKycWithCompany, createDirector, createKycDocument, createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";
import { storeSample } from "../helpers/uploads";

// The review-stage side of document expiry (kyc/documentExpiry.ts): admins see whether each document has expired, an expired identity or
// company document blocks approval, saving an expiry date already reached answers with a warning, and an approved case takes no new uploads.

const today = todayUtc();
const compliance = async () => {
  const { user } = await createAdmin({ roles: ["compliance_admin"] });
  return authHeaderFor(user.id, { roles: ["compliance_admin"] });
};

async function verifiedDoc(investorId: string, expiryDate: Date | null, opts: { category?: KycDocCategory; documentType?: KycDocumentType; ownerType?: KycDocOwnerType; ownerId?: string; status?: "verified" | "rejected" } = {}) {
  const doc = await createKycDocument(investorId, { category: opts.category ?? KycDocCategory.identity, documentType: opts.documentType ?? KycDocumentType.passport, ownerType: opts.ownerType, ownerId: opts.ownerId });
  return prisma.kycDocument.update({ where: { id: doc.id }, data: { expiryDate, status: opts.status ?? "verified", verifiedAt: new Date() } });
}

/** A business case under review whose every required screening is clear, with one director. */
async function cleanBusinessCase() {
  const { investorProfile } = await createUser({ fullName: "Acme Owner" });
  const { profile, companyKyc } = await createBusinessKycWithCompany(investorProfile.id, { status: "under_review" });
  const director = await createDirector(companyKyc.id, "Jane Director");
  for (const subject of [{}, { subjectType: "director" as const, subjectId: director.id }]) {
    await createScreeningResult(profile.id, { ...subject, screeningType: "sanctions", result: "clear" });
    await createScreeningResult(profile.id, { ...subject, screeningType: "pep", result: "clear" });
  }
  return { investorProfile, profile, director };
}

const approve = (kycId: string, headers: Record<string, string>) => request(app).post(`/admin/compliance/${kycId}/decision`).set(headers).send({ decision: "approve", notes: "Fine" });
const caseDetail = (kycId: string, headers: Record<string, string>) => request(app).get(`/admin/compliance/${kycId}`).set(headers);

describe("admin document views: expired and daysUntilExpiry", () => {
  it("are on every document of the case detail, whatever the case status, and the expiry day itself counts as expired", async () => {
    const h = await compliance();
    const { investorProfile } = await createUser();
    const profile = await ensureKycProfile(investorProfile.id, { status: "under_review" });
    const past = await verifiedDoc(investorProfile.id, addDaysUtc(today, -3));
    const due = await verifiedDoc(investorProfile.id, today);
    const future = await verifiedDoc(investorProfile.id, addDaysUtc(today, 12));
    const none = await verifiedDoc(investorProfile.id, null, { category: KycDocCategory.address, documentType: KycDocumentType.proof_of_address });

    const res = await caseDetail(profile.id, h);
    expect(res.status).toBe(200);
    const byId = new Map(res.body.documents.map((d: { id: string }) => [d.id, d]));
    expect(byId.get(past.id)).toMatchObject({ expired: true, daysUntilExpiry: -3 });
    expect(byId.get(due.id)).toMatchObject({ expired: true, daysUntilExpiry: 0 });
    expect(byId.get(future.id)).toMatchObject({ expired: false, daysUntilExpiry: 12 });
    expect(byId.get(none.id)).toMatchObject({ expired: false, daysUntilExpiry: null });
  });

  it("are not added to the investor's own view of their documents", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    await verifiedDoc(investorProfile.id, addDaysUtc(today, -1));
    const res = await request(app).get("/kyc/me").set(authHeaderFor(user.id));
    expect(res.status).toBe(200);
    expect(res.body.documents).toHaveLength(1);
    expect(res.body.documents[0]).not.toHaveProperty("expired");
    expect(res.body.documents[0]).not.toHaveProperty("daysUntilExpiry");
  });
});

describe("an expired identity or company document blocks approval", () => {
  it("names the document and whose it is, in the case detail and in the refused approval", async () => {
    const h = await compliance();
    const { investorProfile, profile, director } = await cleanBusinessCase();
    const expiredId = await verifiedDoc(investorProfile.id, addDaysUtc(today, -10), {
      documentType: KycDocumentType.national_id,
      ownerType: KycDocOwnerType.director,
      ownerId: director.id,
    });

    const detail = await caseDetail(profile.id, h);
    const blockers = detail.body.approvalBlockers;
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatchObject({ reason: "document_expired", subjectType: "director", subjectId: director.id, subjectLabel: "Jane Director", screeningType: null, documentId: expiredId.id });
    expect(blockers[0].message).toMatch(/^The director Jane Director's national ID expired on \d{1,2} \w+ \d{4}\. Ask for a current one before approving\.$/);

    const refused = await approve(profile.id, h);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.blockers).toEqual(blockers);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: profile.id } })).status).toBe("under_review");
  });

  it("covers the company's own documents and a document expiring today; not a rejected, future, dateless or address document", async () => {
    const h = await compliance();
    const { investorProfile, profile } = await cleanBusinessCase();
    await verifiedDoc(investorProfile.id, today, { category: KycDocCategory.company, documentType: KycDocumentType.trade_license, ownerType: KycDocOwnerType.company });
    await verifiedDoc(investorProfile.id, addDaysUtc(today, -5), { status: "rejected" });
    await verifiedDoc(investorProfile.id, addDaysUtc(today, 1));
    await verifiedDoc(investorProfile.id, null);
    await verifiedDoc(investorProfile.id, addDaysUtc(today, -5), { category: KycDocCategory.address, documentType: KycDocumentType.proof_of_address });

    const blockers = (await caseDetail(profile.id, h)).body.approvalBlockers;
    expect(blockers).toEqual([expect.objectContaining({ reason: "document_expired", subjectType: "applicant", subjectId: null, message: "The company's trade licence expires today. Ask for a current one before approving." })]);
  });

  it("an individual's own document names the investor; once the document is rejected the case can be approved", async () => {
    const h = await compliance();
    const { investorProfile } = await createUser({ fullName: "Omar Applicant" });
    const profile = await ensureKycProfile(investorProfile.id, { status: "under_review" });
    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
    const doc = await verifiedDoc(investorProfile.id, addDaysUtc(today, -1));

    const refused = await approve(profile.id, h);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.blockers[0].message).toMatch(/^Omar Applicant's passport expired on /);

    const rejected = await request(app).patch(`/admin/compliance/${profile.id}/documents/${doc.id}`).set(h).send({ status: "rejected", rejectionReason: "Expired" });
    expect(rejected.status).toBe(200);
    expect((await approve(profile.id, h)).status).toBe(200);
  });
});

describe("saving an expiry date that has already been reached", () => {
  const patch = (kycId: string, docId: string, h: Record<string, string>, body: object) => request(app).patch(`/admin/compliance/${kycId}/documents/${docId}`).set(h).send(body);

  it("is saved and answered with a warning; a date still ahead, or only a rejection, has none", async () => {
    const h = await compliance();
    const { investorProfile, kycProfile } = await createApprovedInvestor();
    const doc = await createKycDocument(investorProfile.id);

    const past = await patch(kycProfile.id, doc.id, h, { status: "verified", expiryDate: isoDay(addDaysUtc(today, -2)) });
    expect(past.status).toBe(200);
    expect(past.body.document).toMatchObject({ status: "verified", expired: true, daysUntilExpiry: -2 });
    expect(past.body.warnings).toEqual([{ code: "DOCUMENT_ALREADY_EXPIRED", message: "The expiry date saved for this document has already passed. Ask the investor for a current one." }]);
    expect((await prisma.kycDocument.findUniqueOrThrow({ where: { id: doc.id } })).expiryDate).toEqual(addDaysUtc(today, -2));

    const due = await patch(kycProfile.id, doc.id, h, { expiryDate: isoDay(today) });
    expect(due.body.warnings).toEqual([{ code: "DOCUMENT_ALREADY_EXPIRED", message: "This document expires today, so it already counts as expired. Ask the investor for a current one." }]);

    const ahead = await patch(kycProfile.id, doc.id, h, { expiryDate: isoDay(addDaysUtc(today, 40)) });
    expect(ahead.body).toMatchObject({ document: { expired: false, daysUntilExpiry: 40 }, warnings: [] });

    const other = await createKycDocument(investorProfile.id);
    const rejected = await patch(kycProfile.id, other.id, h, { status: "rejected", rejectionReason: "Blurred" });
    expect(rejected.body.warnings).toEqual([]);
  });
});

describe("an approved case takes no new uploads", () => {
  const body = { documentType: "passport", category: "identity", ownerType: "applicant" };

  it("refuses the presign with 409 and a message for the investor", async () => {
    const { user } = await createApprovedInvestor();
    const res = await request(app).post("/kyc/documents/presign").set(authHeaderFor(user.id)).send({ ...body, fileName: "id.pdf", mimeType: "application/pdf", sizeBytes: 500 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("KYC_DOCUMENTS_LOCKED");
    expect(res.body.error.message).toBe("Your verification is complete, so documents can't be added or replaced here. If one of your documents needs updating, please contact us.");
  });

  it("refuses the registration, records nothing and deletes the file uploaded before the approval", async () => {
    const { user, investorProfile } = await createUser();
    const presign = await request(app).post("/kyc/documents/presign").set(authHeaderFor(user.id)).send({ ...body, fileName: "id.pdf", mimeType: "application/pdf", sizeBytes: 500 });
    expect(presign.status).toBe(200);
    const objectKey = presign.body.objectKey as string;
    await storeSample(objectKey, "application/pdf");

    // Approved between the presign and the registration.
    await ensureKycProfile(investorProfile.id, { status: "approved" });
    const res = await request(app).post("/kyc/documents").set(authHeaderFor(user.id)).send({ ...body, objectKey });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("KYC_DOCUMENTS_LOCKED");
    expect(await prisma.kycDocument.count()).toBe(0);
    expect(await headObject(objectKey)).toBeNull();
  });

  it("still takes uploads while the case is a draft or waiting for more information", async () => {
    for (const status of ["draft", "more_info_requested"] as const) {
      const { user, investorProfile } = await createUser();
      await ensureKycProfile(investorProfile.id, { status });
      const presign = await request(app).post("/kyc/documents/presign").set(authHeaderFor(user.id)).send({ ...body, fileName: "id.pdf", mimeType: "application/pdf", sizeBytes: 500 });
      expect(presign.status, status).toBe(200);
      await storeSample(presign.body.objectKey, "application/pdf");
      expect((await request(app).post("/kyc/documents").set(authHeaderFor(user.id)).send({ ...body, objectKey: presign.body.objectKey })).status, status).toBe(201);
    }
  });
});
