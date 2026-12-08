import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject } from "../../src/lib/s3";
import { addDaysUtc, isoDay, todayUtc } from "../../src/commissions/dates";
import { runDocumentExpiryPass } from "../../src/kyc/expiryAlerts";
import { expiredDocumentBlockers } from "../../src/kyc/documentExpiry";
import { renderNotificationEmail } from "../../src/notifications/templates";
import { createAdmin, createApprovedBusinessInvestor, createApprovedInvestor, createUser } from "../factories/users";
import { createBeneficialOwner, createDirector, createKycDocument, createUboRecord, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";
import { storeSample } from "../helpers/uploads";

// Document requests (kyc/documentRequests.ts): compliance asks an approved investor for a new document; the investor uploads it naming the
// request; verifying it fulfils the request and supersedes the old document; rejecting reopens it; cancelling a submitted one rejects its
// upload. The case stays approved throughout.

const today = todayUtc();

const REQUEST_KEYS = [
  "category", "cancelledAt", "createdAt", "fulfilledAt", "id", "kycProfileId", "ownerId", "ownerLabel", "ownerType", "reason",
  "rejectionReason", "replacesDocumentId", "requestedBy", "status", "submittedAt", "submittedDocumentId",
].sort();

async function complianceAdmin(name = "Carla Compliance") {
  const { user } = await createAdmin({ roles: ["compliance_admin"] });
  await prisma.user.update({ where: { id: user.id }, data: { displayName: name } });
  return { user, h: authHeaderFor(user.id, { roles: ["compliance_admin"] }) };
}

async function verifiedPassport(investorId: string, expiryDate: Date | null = addDaysUtc(today, 10)) {
  const doc = await createKycDocument(investorId);
  return prisma.kycDocument.update({ where: { id: doc.id }, data: { status: "verified", verifiedAt: new Date(), expiryDate } });
}

const raise = (kycId: string, h: Record<string, string>, body: object) => request(app).post(`/admin/compliance/${kycId}/document-requests`).set(h).send(body);
const patchDoc = (kycId: string, docId: string, h: Record<string, string>, body: object) => request(app).patch(`/admin/compliance/${kycId}/documents/${docId}`).set(h).send(body);
const cancel = (kycId: string, id: string, h: Record<string, string>, body: object = {}) => request(app).post(`/admin/compliance/${kycId}/document-requests/${id}/cancel`).set(h).send(body);

/** audit_logs.details as stored (a JSON string). */
const detailsOf = (row: { details: unknown }) => (typeof row.details === "string" ? JSON.parse(row.details) : row.details) as Record<string, unknown>;

const PASSPORT = { documentType: "passport", category: "identity", ownerType: "applicant" };

/** Presign, store a real file and register it, as investor-web does. */
async function upload(userId: string, body: Record<string, unknown>) {
  const h = authHeaderFor(userId);
  const presign = await request(app).post("/kyc/documents/presign").set(h).send({ ...body, fileName: "new passport.pdf", mimeType: "application/pdf", sizeBytes: 500 });
  if (presign.status !== 200) return { presign, register: null, objectKey: null };
  await storeSample(presign.body.objectKey, "application/pdf");
  const { requestId, ...rest } = body;
  const register = await request(app).post("/kyc/documents").set(h).send({ ...rest, ...(requestId ? { requestId } : {}), objectKey: presign.body.objectKey });
  return { presign, register, objectKey: presign.body.objectKey as string };
}

describe("raising a document request", () => {
  it("returns the contract's request on an approved case, audits it and tells the investor (bell + email, the case id alone)", async () => {
    const { user: admin, h } = await complianceAdmin();
    const { user, investorProfile, kycProfile } = await createApprovedInvestor({ fullName: "Amina Investor" });
    const old = await verifiedPassport(investorProfile.id);

    const res = await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", replacesDocumentId: old.id, reason: "Your passport expires soon. Please upload your new one." });
    expect(res.status).toBe(201);
    const r = res.body.request;
    expect(Object.keys(r).sort()).toEqual(REQUEST_KEYS);
    expect(r).toMatchObject({
      kycProfileId: kycProfile.id, ownerType: "investor", ownerId: null, ownerLabel: "Investor: Amina Investor", category: "identity",
      replacesDocumentId: old.id, reason: "Your passport expires soon. Please upload your new one.", status: "open", rejectionReason: null,
      submittedDocumentId: null, requestedBy: { id: admin.id, name: "Carla Compliance", email: admin.email }, submittedAt: null, fulfilledAt: null, cancelledAt: null,
    });
    expect(new Date(r.createdAt).toISOString()).toBe(r.createdAt);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "kyc_document_requested", entityId: r.id } });
    expect(audit.actor).toBe(admin.id);
    expect(JSON.stringify(audit.details)).not.toContain("passport expires");

    const notices = await prisma.notification.findMany({ where: { userId: user.id, type: "kyc.document_requested" }, orderBy: { channel: "asc" } });
    expect(notices.map((n) => n.channel).sort()).toEqual(["email", "in_app"]);
    for (const n of notices) expect(n.payload).toEqual({ kycId: kycProfile.id });
    const bell = await request(app).get("/notifications").set(authHeaderFor(user.id));
    expect(bell.body.items[0]).toMatchObject({ type: "kyc.document_requested", link: { type: "kyc", id: kycProfile.id } });
    const email = renderNotificationEmail("kyc.document_requested", notices[0].payload);
    expect(email.html).toContain("/kyc");
    expect(email.text).not.toMatch(/passport|Amina/i);

    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycProfile.id } })).status).toBe("approved");
  });

  it("is refused on a case that is not approved, and for owners or documents that don't fit", async () => {
    const { h } = await complianceAdmin();
    const { investorProfile } = await createUser();
    const review = await ensureKycProfile(investorProfile.id, { status: "under_review" });
    const refused = await raise(review.id, h, { ownerType: "investor", category: "identity", reason: "Need it" });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("KYC_CASE_NOT_APPROVED");

    const { investorProfile: inv, kycProfile } = await createApprovedInvestor();
    const passport = await verifiedPassport(inv.id);
    expect((await raise(kycProfile.id, h, { ownerType: "investor", ownerId: inv.id, category: "identity", reason: "x" })).status).toBe(422);
    expect((await raise(kycProfile.id, h, { ownerType: "director", category: "identity", reason: "x" })).status).toBe(422);
    expect((await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", reason: "  " })).status).toBe(422);
    expect((await raise(kycProfile.id, h, { ownerType: "company", category: "company", reason: "x" })).body.error.code).toBe("DOCUMENT_REQUEST_OWNER_INVALID");
    expect((await raise(kycProfile.id, h, { ownerType: "investor", category: "address", replacesDocumentId: passport.id, reason: "x" })).body.error.code).toBe("REPLACED_DOCUMENT_MISMATCH");

    // Another investor's document or director is not found on this case.
    const { investorProfile: other } = await createApprovedInvestor();
    const foreign = await verifiedPassport(other.id);
    expect((await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", replacesDocumentId: foreign.id, reason: "x" })).status).toBe(404);

    // One live request per replaced document.
    expect((await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", replacesDocumentId: passport.id, reason: "x" })).status).toBe(201);
    expect((await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", replacesDocumentId: passport.id, reason: "y" })).status).toBe(409);
  });

  it("resolves directors, UBOs, beneficial owners and the company to the owner type their documents use", async () => {
    const { h } = await complianceAdmin();
    const { kycProfile } = await createApprovedBusinessInvestor();
    const company = await prisma.companyKyc.findFirstOrThrow({ where: { kycProfileId: kycProfile.id } });
    const director = await createDirector(company.id, "Jane Smith");
    const ubo = await createUboRecord(company.id, "Umar Owner");

    const d = await raise(kycProfile.id, h, { ownerType: "director", ownerId: director.id, category: "identity", reason: "x" });
    expect(d.body.request).toMatchObject({ ownerType: "director", ownerId: director.id, ownerLabel: "Director: Jane Smith" });
    const u = await raise(kycProfile.id, h, { ownerType: "ubo", ownerId: ubo.id, category: "identity", reason: "x" });
    expect(u.body.request).toMatchObject({ ownerType: "ubo", ownerId: ubo.id, ownerLabel: "UBO: Umar Owner" });
    const c = await raise(kycProfile.id, h, { ownerType: "company", category: "company", reason: "x" });
    expect(c.body.request).toMatchObject({ ownerType: "company", ownerId: company.id, ownerLabel: "Company" });
    expect((await raise(kycProfile.id, h, { ownerType: "director", ownerId: ubo.id, category: "identity", reason: "x" })).status).toBe(404);

    const stored = await prisma.kycDocumentRequest.findMany({ where: { kycProfileId: kycProfile.id } });
    expect(stored.map((r) => r.ownerType).sort()).toEqual(["company", "director", "ubo"]);

    // An individual acting on behalf of someone: "ubo" names the beneficial owner, stored as beneficial_owner.
    const { kycProfile: individual } = await createApprovedInvestor();
    const bo = await createBeneficialOwner(individual.id, "Bea Owner");
    const b = await raise(individual.id, h, { ownerType: "ubo", ownerId: bo.id, category: "identity", reason: "x" });
    expect(b.body.request).toMatchObject({ ownerType: "ubo", ownerId: bo.id, ownerLabel: "Beneficial owner: Bea Owner" });
    expect((await prisma.kycDocumentRequest.findUniqueOrThrow({ where: { id: b.body.request.id } })).ownerType).toBe("beneficial_owner");
  });

  it("is for the compliance roles only", async () => {
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const { kycProfile } = await createApprovedInvestor();
    const res = await raise(kycProfile.id, authHeaderFor(finance.id, { roles: ["finance_admin"] }), { ownerType: "investor", category: "identity", reason: "x" });
    expect(res.status).toBe(403);
  });
});

describe("uploading for a request", () => {
  it("takes the upload only with a matching open request; it becomes submitted and compliance is told", async () => {
    const { user: admin, h } = await complianceAdmin();
    const { user, investorProfile, kycProfile } = await createApprovedInvestor();
    const old = await verifiedPassport(investorProfile.id);
    const req = (await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", replacesDocumentId: old.id, reason: "New passport please" })).body.request;

    // No requestId: the existing lock.
    const none = await upload(user.id, PASSPORT);
    expect(none.presign.status).toBe(409);
    expect(none.presign.body.error.code).toBe("KYC_DOCUMENTS_LOCKED");

    // Wrong category for the request: refused the same way, at presign.
    const wrong = await upload(user.id, { documentType: "proof_of_address", category: "address", ownerType: "applicant", requestId: req.id });
    expect(wrong.presign.status).toBe(409);
    expect(wrong.presign.body.error.code).toBe("KYC_DOCUMENTS_LOCKED");

    const ok = await upload(user.id, { ...PASSPORT, requestId: req.id });
    expect(ok.register!.status).toBe(201);
    const docId = ok.register!.body.document.id;
    expect(ok.register!.body.document).not.toHaveProperty("supersededById");

    const stored = await prisma.kycDocumentRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(stored).toMatchObject({ status: "submitted", submittedDocumentId: docId });
    expect(stored.submittedAt).toBeInstanceOf(Date);

    const told = await prisma.notification.findMany({ where: { userId: admin.id, type: "kyc.document_request_submitted" } });
    expect(told.map((n) => n.channel).sort()).toEqual(["email", "in_app"]);
    for (const n of told) expect(n.payload).toEqual({ kycId: kycProfile.id });
    expect(renderNotificationEmail("kyc.document_request_submitted", told[0].payload).html).toContain(`/compliance/${kycProfile.id}`);

    const upload1 = await prisma.auditLog.findFirstOrThrow({ where: { action: "kyc_document_uploaded", entityId: docId } });
    expect(detailsOf(upload1).documentRequestId).toBe(req.id);

    // Submitted, so not open: a second upload for it is refused.
    expect((await upload(user.id, { ...PASSPORT, requestId: req.id })).presign.status).toBe(409);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycProfile.id } })).status).toBe("approved");
  });

  it("refuses at registration (and deletes the file) when the request closed after the presign, or is another investor's", async () => {
    const { h } = await complianceAdmin();
    const { user, kycProfile } = await createApprovedInvestor();
    const req = (await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", reason: "x" })).body.request;
    const presign = await request(app).post("/kyc/documents/presign").set(authHeaderFor(user.id)).send({ ...PASSPORT, requestId: req.id, fileName: "p.pdf", mimeType: "application/pdf", sizeBytes: 500 });
    expect(presign.status).toBe(200);
    await storeSample(presign.body.objectKey, "application/pdf");
    expect((await cancel(kycProfile.id, req.id, h)).status).toBe(200);

    const res = await request(app).post("/kyc/documents").set(authHeaderFor(user.id)).send({ ...PASSPORT, requestId: req.id, objectKey: presign.body.objectKey });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("KYC_DOCUMENTS_LOCKED");
    expect(await headObject(presign.body.objectKey)).toBeNull();
    expect(await prisma.kycDocument.count({ where: { kycProfileId: kycProfile.id } })).toBe(0);

    const { user: other } = await createApprovedInvestor();
    const req2 = (await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", reason: "x" })).body.request;
    expect((await upload(other.id, { ...PASSPORT, requestId: req2.id })).presign.status).toBe(409);
  });

  it("takes the owner from the request: a contradicting ownerType or ownerId is ignored", async () => {
    const { h } = await complianceAdmin();
    const { user, kycProfile } = await createApprovedBusinessInvestor();
    const company = await prisma.companyKyc.findFirstOrThrow({ where: { kycProfileId: kycProfile.id } });
    const jane = await createDirector(company.id, "Jane Smith");
    const john = await createDirector(company.id, "John Smith");
    const req = (await raise(kycProfile.id, h, { ownerType: "director", ownerId: jane.id, category: "identity", reason: "x" })).body.request;
    const body = { documentType: "passport", category: "identity", requestId: req.id };

    // John's id and a wrong owner type: the document still goes to Jane, the director asked for.
    const wrong = await upload(user.id, { ...body, ownerType: "company", ownerId: john.id });
    expect(wrong.presign.body.objectKey).toContain("/director/identity/");
    expect(wrong.register!.status).toBe(201);
    const doc = await prisma.kycDocument.findUniqueOrThrow({ where: { id: wrong.register!.body.document.id } });
    expect(doc).toMatchObject({ ownerType: "director", ownerId: jane.id });
    expect(await prisma.kycDocument.count({ where: { ownerId: john.id } })).toBe(0);

    // Neither needs to be sent at all.
    const req2 = (await raise(kycProfile.id, h, { ownerType: "director", ownerId: john.id, category: "identity", reason: "x" })).body.request;
    const bare = await upload(user.id, { ...body, requestId: req2.id });
    expect(bare.register!.status).toBe(201);
    expect(bare.register!.body.document).toMatchObject({ ownerType: "director", ownerId: john.id });
  });

  it("stores a beneficial owner's document as beneficial_owner when the client says ubo (or nothing)", async () => {
    const { h } = await complianceAdmin();
    const { user, kycProfile } = await createApprovedInvestor();
    const bo = await createBeneficialOwner(kycProfile.id, "Bea Owner");
    // Compliance names the person "ubo" (the API's one word); the case stores a beneficial owner.
    const req = (await raise(kycProfile.id, h, { ownerType: "ubo", ownerId: bo.id, category: "identity", reason: "x" })).body.request;
    expect((await prisma.kycDocumentRequest.findUniqueOrThrow({ where: { id: req.id } })).ownerType).toBe("beneficial_owner");

    const guessed = await upload(user.id, { documentType: "passport", category: "identity", ownerType: "ubo", ownerId: bo.id, requestId: req.id });
    expect(guessed.presign.status).toBe(200);
    expect(guessed.presign.body.objectKey).toContain("/beneficial_owner/identity/");
    expect(guessed.register!.status).toBe(201);
    expect(guessed.register!.body.document).toMatchObject({ ownerType: "beneficial_owner", ownerId: bo.id });
    expect(await prisma.kycDocumentRequest.findUniqueOrThrow({ where: { id: req.id } })).toMatchObject({ status: "submitted", submittedDocumentId: guessed.register!.body.document.id });

    // Without the owner at all, and without a requestId an owner is still required.
    const req2 = (await raise(kycProfile.id, h, { ownerType: "ubo", ownerId: bo.id, category: "identity", reason: "again" })).body.request;
    const bare = await upload(user.id, { documentType: "passport", category: "identity", requestId: req2.id });
    expect(bare.register!.status).toBe(201);
    expect(bare.register!.body.document).toMatchObject({ ownerType: "beneficial_owner", ownerId: bo.id });
    const missing = await request(app).post("/kyc/documents/presign").set(authHeaderFor(user.id)).send({ documentType: "passport", category: "identity", fileName: "p.pdf", mimeType: "application/pdf", sizeBytes: 500 });
    expect(missing.status).toBe(422);
  });
});

describe("deciding the uploaded document", () => {
  async function submitted() {
    const { user: admin, h } = await complianceAdmin();
    const { user, investorProfile, kycProfile } = await createApprovedInvestor();
    const old = await verifiedPassport(investorProfile.id, addDaysUtc(today, -1));
    const req = (await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", replacesDocumentId: old.id, reason: "New one please" })).body.request;
    const docId = (await upload(user.id, { ...PASSPORT, requestId: req.id })).register!.body.document.id as string;
    return { admin, h, user, investorProfile, kycProfile, old, req, docId };
  }

  it("verify: the request is fulfilled and the old document superseded in the same change; it leaves expiry everywhere", async () => {
    const { admin, h, kycProfile, old, req, docId } = await submitted();

    // Before: the old, expired passport shows in the expiring queue filter.
    const queue = () => request(app).get("/admin/compliance/queue?documentsExpiring=true").set(h);
    expect((await queue()).body.items.map((i: { kycId: string }) => i.kycId)).toContain(kycProfile.id);

    const res = await patchDoc(kycProfile.id, docId, h, { status: "verified", expiryDate: isoDay(addDaysUtc(today, 3650)) });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ id: docId, supersededById: null, supersededByTitle: null });

    const request1 = await prisma.kycDocumentRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(request1.status).toBe("fulfilled");
    expect(request1.fulfilledAt).toBeInstanceOf(Date);
    expect((await prisma.kycDocument.findUniqueOrThrow({ where: { id: old.id } })).supersededById).toBe(docId);
    expect(await prisma.auditLog.count({ where: { action: "kyc_document_request_fulfilled", entityId: req.id, actor: admin.id } })).toBe(1);

    const detail = await request(app).get(`/admin/compliance/${kycProfile.id}`).set(h);
    const oldView = detail.body.documents.find((d: { id: string }) => d.id === old.id);
    expect(oldView).toMatchObject({ supersededById: docId });
    expect(oldView.supersededByTitle).toMatch(/^Passport, uploaded \d{1,2} \w+ \d{4}$/);
    expect(detail.body.approvalBlockers.filter((b: { reason: string }) => b.reason === "document_expired")).toEqual([]);

    // Superseded: out of the queue filter, the expiry alerts and the approval blockers.
    expect((await queue()).body.items.map((i: { kycId: string }) => i.kycId)).not.toContain(kycProfile.id);
    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 0, expired: 0 });
    const oldRow = await prisma.kycDocument.findUniqueOrThrow({ where: { id: old.id } });
    expect(expiredDocumentBlockers([oldRow], [])).toEqual([]);
    expect(expiredDocumentBlockers([{ ...oldRow, supersededById: null }], [])).toHaveLength(1);

    // A superseded document stays superseded (trigger), and the fulfilled request is final.
    await expect(prisma.kycDocument.update({ where: { id: old.id }, data: { supersededById: null } })).rejects.toThrow();
    await expect(prisma.kycDocumentRequest.update({ where: { id: req.id }, data: { reason: "changed" } })).rejects.toThrow();

    // The document that fulfilled it can't be rejected afterwards.
    const late = await patchDoc(kycProfile.id, docId, h, { status: "rejected", rejectionReason: "Second thoughts" });
    expect(late.status).toBe(409);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycProfile.id } })).status).toBe("approved");
  });

  it("reject: the request is open again with the reason, the investor is told, and a new upload clears the reason", async () => {
    const { h, user, kycProfile, old, req, docId } = await submitted();
    const res = await patchDoc(kycProfile.id, docId, h, { status: "rejected", rejectionReason: "The photo page is cut off." });
    expect(res.status).toBe(200);

    const mine = await request(app).get("/kyc/me/document-requests").set(authHeaderFor(user.id));
    expect(mine.body.requests[0]).toMatchObject({ id: req.id, status: "open", rejectionReason: "The photo page is cut off.", submittedDocumentId: null, submittedAt: null });
    expect(await prisma.auditLog.count({ where: { action: "kyc_document_request_rejected", entityId: req.id } })).toBe(1);
    const told = await prisma.notification.findMany({ where: { userId: user.id, type: "kyc.document_request_rejected" } });
    expect(told.map((n) => n.channel).sort()).toEqual(["email", "in_app"]);
    for (const n of told) expect(n.payload).toEqual({ kycId: kycProfile.id });
    expect(renderNotificationEmail("kyc.document_request_rejected", told[0].payload).text).not.toContain("cut off");
    expect((await prisma.kycDocument.findUniqueOrThrow({ where: { id: old.id } })).supersededById).toBeNull();

    const again = await upload(user.id, { ...PASSPORT, requestId: req.id });
    expect(again.register!.status).toBe(201);
    expect(await prisma.kycDocumentRequest.findUniqueOrThrow({ where: { id: req.id } })).toMatchObject({ status: "submitted", rejectionReason: null, submittedDocumentId: again.register!.body.document.id });
  });
});

describe("cancelling a request", () => {
  it("an open one is cancelled; the note stays admin-only; a second cancel is 409", async () => {
    const { user: admin, h } = await complianceAdmin();
    const { user, kycProfile } = await createApprovedInvestor();
    const req = (await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", reason: "x" })).body.request;
    const res = await cancel(kycProfile.id, req.id, h, { note: "Raised by mistake" });
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: "cancelled", submittedDocumentId: null, requestedBy: { id: admin.id, name: "Carla Compliance", email: admin.email } });
    expect(res.body.request.cancelledAt).toEqual(expect.any(String));
    expect(res.body.request).not.toHaveProperty("cancelNote");
    expect((await prisma.kycDocumentRequest.findUniqueOrThrow({ where: { id: req.id } })).cancelNote).toBe("Raised by mistake");
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "kyc_document_request_cancelled", entityId: req.id } });
    expect(audit.actor).toBe(admin.id);
    expect(JSON.stringify(audit.details)).not.toContain("mistake");
    expect(await prisma.notification.count({ where: { userId: user.id, type: { in: ["kyc.document_request_rejected"] } } })).toBe(0);

    const again = await cancel(kycProfile.id, req.id, h);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("DOCUMENT_REQUEST_NOT_OPEN");
  });

  it("a submitted one rejects its pending upload with the fixed reason, audited, in the same transaction", async () => {
    const { user: admin, h } = await complianceAdmin();
    const { user, kycProfile } = await createApprovedInvestor();
    const req = (await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", reason: "x" })).body.request;
    const docId = (await upload(user.id, { ...PASSPORT, requestId: req.id })).register!.body.document.id as string;

    const res = await cancel(kycProfile.id, req.id, h);
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: "cancelled", submittedDocumentId: docId });
    expect(await prisma.kycDocument.findUniqueOrThrow({ where: { id: docId } })).toMatchObject({ status: "rejected", rejectionReason: "Request cancelled by compliance" });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "document_status_update", entityId: docId } });
    expect(audit.actor).toBe(admin.id);
    expect(detailsOf(audit)).toEqual({ oldStatus: "pending", newStatus: "rejected", documentRequestId: req.id });
  });

  it("a request of another case is not found", async () => {
    const { h } = await complianceAdmin();
    const { kycProfile: a } = await createApprovedInvestor();
    const { kycProfile: b } = await createApprovedInvestor();
    const req = (await raise(a.id, h, { ownerType: "investor", category: "identity", reason: "x" })).body.request;
    expect((await cancel(b.id, req.id, h)).status).toBe(404);
  });
});

describe("listing requests", () => {
  it("admin: newest first; investor: own only, open and submitted first, no requester, labelled You", async () => {
    const { user: adminUser, h } = await complianceAdmin();
    const { user, kycProfile } = await createApprovedInvestor();
    const first =(await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", reason: "first" })).body.request;
    const second = (await raise(kycProfile.id, h, { ownerType: "investor", category: "address", reason: "second" })).body.request;
    const third = (await raise(kycProfile.id, h, { ownerType: "investor", category: "source_of_funds", reason: "third" })).body.request;
    await cancel(kycProfile.id, third.id, h);
    await upload(user.id, { documentType: "passport", category: "identity", ownerType: "applicant", requestId: first.id });

    const admin = await request(app).get(`/admin/compliance/${kycProfile.id}/document-requests`).set(h);
    expect(admin.status).toBe(200);
    expect(admin.body.requests.map((r: { id: string }) => r.id)).toEqual([third.id, second.id, first.id]);
    for (const r of admin.body.requests) expect(r.requestedBy).toEqual({ id: adminUser.id, name: "Carla Compliance", email: adminUser.email });

    const mine = await request(app).get("/kyc/me/document-requests").set(authHeaderFor(user.id));
    expect(mine.status).toBe(200);
    expect(mine.body.requests.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([[second.id, "open"], [first.id, "submitted"], [third.id, "cancelled"]]);
    for (const r of mine.body.requests) {
      expect(Object.keys(r).sort()).toEqual(REQUEST_KEYS.filter((k) => k !== "requestedBy"));
      expect(r.ownerLabel).toBe("You");
    }
    expect(JSON.stringify(mine.body)).not.toContain("Carla");
    expect(JSON.stringify(mine.body)).not.toContain(adminUser.email);
    expect(JSON.stringify(mine.body)).not.toContain(adminUser.id);
    expect(JSON.stringify(mine.body)).not.toContain("requestedBy");

    const { user: stranger } = await createApprovedInvestor();
    expect((await request(app).get("/kyc/me/document-requests").set(authHeaderFor(stranger.id))).body).toEqual({ requests: [] });
    expect((await request(app).get("/admin/compliance/00000000-0000-4000-8000-000000000000/document-requests").set(h)).status).toBe(404);
  });
});

describe("nothing else is blocked", () => {
  it("an expired, unreplaced document leaves the case approved and adds no blocker outside review", async () => {
    const { h } = await complianceAdmin();
    const { investorProfile, kycProfile } = await createApprovedInvestor();
    await verifiedPassport(investorProfile.id, addDaysUtc(today, -30));
    await raise(kycProfile.id, h, { ownerType: "investor", category: "identity", reason: "x" });
    await runDocumentExpiryPass(today);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycProfile.id } })).status).toBe("approved");
    expect((await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } })).kycStatus).toBe("approved");
  });
});
