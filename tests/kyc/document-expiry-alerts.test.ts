import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { runDocumentExpiryPass } from "../../src/kyc/expiryAlerts";
import { renderNotificationEmail } from "../../src/notifications/templates";
import { addDaysUtc, todayUtc } from "../../src/commissions/dates";
import { KycDocCategory, KycDocumentType, type KycDocOwnerType } from "../../src/generated/prisma/client";
import { createAdmin, createApprovedBusinessInvestor, createApprovedInvestor, createUser } from "../factories/users";
import { createKycDocument, createKycReview, createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

const INVESTOR_TYPES = ["kyc.document_expiring", "kyc.document_expired"];
const ADMIN_TYPES = ["kyc.documents_expiring", "kyc.documents_expired"];

const today = todayUtc();

async function expiringDoc(investorId: string, expiryDate: Date, opts: { category?: KycDocCategory; documentType?: KycDocumentType; ownerType?: KycDocOwnerType; status?: "pending" | "verified" | "rejected" } = {}) {
  const doc = await createKycDocument(investorId, { category: opts.category ?? KycDocCategory.identity, documentType: opts.documentType ?? KycDocumentType.passport, ownerType: opts.ownerType });
  return prisma.kycDocument.update({ where: { id: doc.id }, data: { expiryDate, status: opts.status ?? "verified" } });
}

const investorNotices = (userId: string) => prisma.notification.findMany({ where: { userId, type: { in: INVESTOR_TYPES } }, orderBy: { createdAt: "asc" } });
const adminNotices = (userId: string) => prisma.notification.findMany({ where: { userId, type: { in: ADMIN_TYPES } }, orderBy: [{ type: "asc" }, { channel: "asc" }] });

describe("KYC/KYB document expiry alerts", () => {
  it("tells the investor and the compliance roles (both in the bell only) 30 days ahead, once per document", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user, investorProfile, kycProfile } = await createApprovedInvestor({ fullName: "Amina Expiring" });
    const doc = await expiringDoc(investorProfile.id, addDaysUtc(today, 30));

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 1, expired: 0 });

    const mine = await investorNotices(user.id);
    expect(mine.map((n) => [n.type, n.channel])).toEqual([["kyc.document_expiring", "in_app"]]);
    expect(mine[0].payload).toEqual({ kycId: kycProfile.id });

    const theirs = await adminNotices(compliance.id);
    expect(theirs.map((n) => [n.type, n.channel])).toEqual([["kyc.documents_expiring", "in_app"]]);
    expect(theirs[0].payload).toEqual({ kycId: kycProfile.id, documentCount: 1, investorCount: 1, investors: [{ name: "Amina Expiring", rfid: null }] });

    const alerts = await prisma.kycDocumentExpiryAlert.findMany({ where: { kycDocumentId: doc.id } });
    expect(alerts.map((a) => a.threshold)).toEqual(["expiring_soon"]);

    // The bell copy is the fixed sentence and links to the KYC case.
    const bell = await request(app).get("/notifications").set(authHeaderFor(user.id));
    expect(bell.status).toBe(200);
    expect(bell.body.items).toEqual([expect.objectContaining({ type: "kyc.document_expiring", title: "A document on your profile is about to expire", link: { type: "kyc", id: kycProfile.id } })]);
  });

  it("tells the expiry day once more, and a document first seen already expired gets only the expired notice", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user: a, investorProfile: aProfile } = await createApprovedInvestor();
    const { user: b, investorProfile: bProfile } = await createApprovedInvestor();
    await expiringDoc(aProfile.id, addDaysUtc(today, 30));
    await expiringDoc(bProfile.id, addDaysUtc(today, -3));

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 1, expired: 1 });
    expect((await investorNotices(a.id)).map((n) => n.type)).toEqual(["kyc.document_expiring"]);
    expect((await investorNotices(b.id)).map((n) => n.type)).toEqual(["kyc.document_expired"]);

    // Thirty days on, A's document reaches its expiry date: the expired notice, once. B's is not told again.
    const expiryDay = addDaysUtc(today, 30);
    expect(await runDocumentExpiryPass(expiryDay)).toEqual({ expiringSoon: 0, expired: 1 });
    expect((await investorNotices(a.id)).map((n) => n.type)).toEqual(["kyc.document_expiring", "kyc.document_expired"]);
    expect((await investorNotices(b.id)).map((n) => n.type)).toEqual(["kyc.document_expired"]);

    const bell = await request(app).get("/notifications").set(authHeaderFor(a.id));
    expect(bell.body.items[0]).toMatchObject({ type: "kyc.document_expired", title: "A document on your profile has expired" });

    // One admin summary per case per threshold per run that found something new.
    const summaries = (await adminNotices(compliance.id)).filter((n) => n.channel === "in_app").map((n) => n.type).sort();
    expect(summaries).toEqual(["kyc.documents_expired", "kyc.documents_expired", "kyc.documents_expiring"]);
  });

  it("is once-only: a second run on the same day, or the next day, tells no one again", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user, investorProfile } = await createApprovedInvestor();
    await expiringDoc(investorProfile.id, addDaysUtc(today, 10));
    await expiringDoc(investorProfile.id, addDaysUtc(today, -1), { documentType: KycDocumentType.national_id });

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 1, expired: 1 });
    const before = { investor: (await investorNotices(user.id)).length, admin: (await adminNotices(compliance.id)).length, alerts: await prisma.kycDocumentExpiryAlert.count() };
    expect(before).toEqual({ investor: 2, admin: 2, alerts: 2 });

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 0, expired: 0 });
    expect(await runDocumentExpiryPass(addDaysUtc(today, 1))).toEqual({ expiringSoon: 0, expired: 0 });
    // Two passes at once still tell each document once (the unique index decides).
    await Promise.all([runDocumentExpiryPass(today), runDocumentExpiryPass(today)]);

    expect({ investor: (await investorNotices(user.id)).length, admin: (await adminNotices(compliance.id)).length, alerts: await prisma.kycDocumentExpiryAlert.count() }).toEqual(before);
  });

  it("a corrected expiry date is a new key and is told again", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const doc = await expiringDoc(investorProfile.id, addDaysUtc(today, 5));
    await runDocumentExpiryPass(today);
    await prisma.kycDocument.update({ where: { id: doc.id }, data: { expiryDate: addDaysUtc(today, 20) } });
    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 1, expired: 0 });
    expect((await investorNotices(user.id)).map((n) => n.type)).toEqual(["kyc.document_expiring", "kyc.document_expiring"]);
  });

  it("goes to the compliance roles only (compliance admin, admin and super admin, active accounts), never to a finance admin", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const { user: deactivated } = await createAdmin({ roles: ["compliance_admin"] });
    await prisma.user.update({ where: { id: deactivated.id }, data: { status: "inactive" } });
    const { investorProfile } = await createApprovedInvestor();
    await expiringDoc(investorProfile.id, addDaysUtc(today, 7));

    await runDocumentExpiryPass(today);

    expect((await adminNotices(compliance.id)).length).toBe(1);
    expect((await adminNotices(superAdmin.id)).length).toBe(1);
    expect((await adminNotices(admin.id)).length).toBe(1);
    expect(await adminNotices(finance.id)).toEqual([]);
    expect(await adminNotices(deactivated.id)).toEqual([]);
  });

  it("skips investors whose KYC/KYB is not approved, closed accounts, and documents that do not count", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const skippedUsers: string[] = [];
    for (const status of ["draft", "submitted", "under_review", "more_info_requested", "rejected"] as const) {
      const { user, investorProfile } = await createUser();
      await ensureKycProfile(investorProfile.id, { status });
      await expiringDoc(investorProfile.id, addDaysUtc(today, 3));
      await expiringDoc(investorProfile.id, addDaysUtc(today, -3), { documentType: KycDocumentType.national_id });
      skippedUsers.push(user.id);
    }
    const { user: closed, investorProfile: closedProfile } = await createApprovedInvestor();
    await prisma.user.update({ where: { id: closed.id }, data: { status: "closed" } });
    await expiringDoc(closedProfile.id, addDaysUtc(today, 3));
    skippedUsers.push(closed.id);

    // Approved, but nothing that counts: no expiry date, beyond the window, rejected, or a proof of address.
    const { user: approved, investorProfile: approvedProfile } = await createApprovedInvestor();
    await createKycDocument(approvedProfile.id);
    await expiringDoc(approvedProfile.id, addDaysUtc(today, 31));
    await expiringDoc(approvedProfile.id, addDaysUtc(today, 2), { status: "rejected" });
    await expiringDoc(approvedProfile.id, addDaysUtc(today, 2), { category: KycDocCategory.address, documentType: KycDocumentType.proof_of_address });
    skippedUsers.push(approved.id);

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 0, expired: 0 });
    for (const id of skippedUsers) expect(await investorNotices(id), id).toEqual([]);
    expect(await adminNotices(compliance.id)).toEqual([]);
    expect(await prisma.kycDocumentExpiryAlert.count()).toBe(0);
  });

  it("covers a KYB company document and a director's identity document, and names each investor once", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user, investorProfile, kycProfile } = await createApprovedBusinessInvestor({ fullName: "Acme Owner" });
    const director = await prisma.companyDirector.create({ data: { companyKycId: (await prisma.companyKyc.findFirstOrThrow({ where: { kycProfile: { investorId: investorProfile.id } } })).id, fullName: "Dina Director" } });
    await expiringDoc(investorProfile.id, addDaysUtc(today, 12), { category: KycDocCategory.company, documentType: KycDocumentType.trade_license, ownerType: "company" });
    await expiringDoc(investorProfile.id, addDaysUtc(today, 20), { ownerType: "director" });
    await prisma.kycDocument.updateMany({ where: { ownerType: "director" }, data: { ownerId: director.id } });

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 2, expired: 0 });
    expect((await investorNotices(user.id)).length).toBe(2);
    const summary = (await adminNotices(compliance.id)).find((n) => n.channel === "in_app")!;
    expect(summary.payload).toEqual({ kycId: kycProfile.id, documentCount: 2, investorCount: 1, investors: [{ name: "Acme Owner", rfid: null }] });
  });

  it("tells compliance once per case, each summary linking to its case (bell and the email's button)", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { investorProfile: a, kycProfile: aCase } = await createApprovedInvestor({ fullName: "Ana First" });
    const { investorProfile: b, kycProfile: bCase } = await createApprovedInvestor({ fullName: "Ben Second" });
    await expiringDoc(a.id, addDaysUtc(today, 5));
    await expiringDoc(a.id, addDaysUtc(today, 9), { documentType: KycDocumentType.national_id });
    await expiringDoc(b.id, addDaysUtc(today, 6));

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 3, expired: 0 });
    const summaries = (await adminNotices(compliance.id)).filter((n) => n.channel === "in_app");
    expect(summaries.map((n) => n.payload).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))).toEqual(
      [
        { kycId: aCase.id, documentCount: 2, investorCount: 1, investors: [{ name: "Ana First", rfid: null }] },
        { kycId: bCase.id, documentCount: 1, investorCount: 1, investors: [{ name: "Ben Second", rfid: null }] },
      ].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
    );
    const bell = await request(app).get("/admin/notifications").set(authHeaderFor(compliance.id, { roles: ["compliance_admin"] }));
    expect(bell.status).toBe(200);
    const links = bell.body.items
      .filter((i: { type: string }) => i.type === "kyc.documents_expiring")
      .map((i: { link: unknown }) => i.link);
    expect(links).toHaveLength(2);
    expect(links).toEqual(expect.arrayContaining([{ type: "kyc", id: aCase.id }, { type: "kyc", id: bCase.id }]));
    const email = renderNotificationEmail("kyc.documents_expiring", summaries[0].payload);
    expect(email.html).toContain(`/compliance/${(summaries[0].payload as { kycId: string }).kycId}`);
  });

  it("skips a superseded document (replaced through a fulfilled document request)", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const old = await expiringDoc(investorProfile.id, addDaysUtc(today, -2));
    const fresh = await expiringDoc(investorProfile.id, addDaysUtc(today, 900));
    await prisma.kycDocument.update({ where: { id: old.id }, data: { supersededById: fresh.id } });
    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 0, expired: 0 });
    expect(await investorNotices(user.id)).toEqual([]);
  });

  it("changes no KYC or document status", async () => {
    const { investorProfile, kycProfile } = await createApprovedInvestor();
    const doc = await expiringDoc(investorProfile.id, addDaysUtc(today, -10));
    await runDocumentExpiryPass(today);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycProfile.id } })).status).toBe("approved");
    expect((await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } })).kycStatus).toBe("approved");
    expect((await prisma.kycDocument.findUniqueOrThrow({ where: { id: doc.id } })).status).toBe("verified");
  });

  it("an investor notice carries no screening result, risk level or reviewer, in the stored row or in the bell", async () => {
    const { user: reviewer } = await createAdmin({ roles: ["compliance_admin"], email: `reviewer-${Date.now()}@test.example.local` });
    const { user, investorProfile, kycProfile } = await createApprovedInvestor();
    await prisma.kycProfile.update({ where: { id: kycProfile.id }, data: { riskLevel: "high", suggestedRiskLevel: "high", riskScore: 87, reviewedBy: reviewer.id, notes: "Internal compliance note" } });
    const screening = await createScreeningResult(kycProfile.id, { result: "potential_match", reviewedBy: reviewer.id });
    const review = await createKycReview(kycProfile.id, { reviewer: reviewer.id, notes: "Reviewer decision text" });
    const soon = await expiringDoc(investorProfile.id, addDaysUtc(today, 4));
    const gone = await expiringDoc(investorProfile.id, today, { documentType: KycDocumentType.national_id });
    await runDocumentExpiryPass(today);

    const rows = await investorNotices(user.id);
    expect(rows.map((r) => r.type).sort()).toEqual(INVESTOR_TYPES.slice().sort());
    const bell = await request(app).get("/notifications").set(authHeaderFor(user.id));
    expect(bell.status).toBe(200);
    const shown = bell.body.items.filter((i: { type: string }) => INVESTOR_TYPES.includes(i.type));
    expect(shown).toHaveLength(2);

    for (const row of rows) expect(Object.keys(row.payload as object)).toEqual(["kycId"]);
    const everything = JSON.stringify({ payloads: rows.map((r) => r.payload), shown });
    const forbidden = [
      /risk/i, /screen/i, /review/i, /sanction/i, /\bpep\b/i, /match/i, /\bhigh\b/i, /\b87\b/,
      reviewer.id, reviewer.email, screening.id, review.id, soon.id, gone.id,
      "Internal compliance note", "Reviewer decision text",
    ];
    for (const f of forbidden) {
      if (typeof f === "string") expect(everything, f).not.toContain(f);
      else expect(everything, String(f)).not.toMatch(f);
    }
  });

  it("the admin email names the count and the investors (name and RFID), at most 25 names, and reads nothing else", () => {
    const rendered = renderNotificationEmail("kyc.documents_expired", {
      documentCount: 3,
      investorCount: 2,
      investors: [{ name: "Amina Expiring", rfid: "BX-RFID-123456" }, { name: "Bo Later", rfid: null }],
      riskLevel: "high",
      kycId: "00000000-0000-4000-8000-000000000001",
    });
    expect(rendered.text).toContain("3 documents for 2 investors: Amina Expiring (BX-RFID-123456), Bo Later.");
    // The case id is read for the button's link to the case, and nowhere else.
    const all = `${rendered.text}${rendered.html}`;
    expect(all).toContain("/compliance/00000000-0000-4000-8000-000000000001");
    expect(all.replaceAll("/compliance/00000000-0000-4000-8000-000000000001", "")).not.toMatch(/high|00000000-0000/);

    const many = Array.from({ length: 30 }, (_, i) => ({ name: `Investor ${i + 1}`, rfid: null }));
    const capped = renderNotificationEmail("kyc.documents_expiring", { documentCount: 30, investorCount: 30, investors: many });
    expect(capped.text).toContain("Investor 25 and 5 others.");
    expect(capped.text).not.toContain("Investor 26");
    expect(renderNotificationEmail("kyc.documents_expiring", { documentCount: 1, investorCount: 1, investors: [{ name: "Solo", rfid: null }] }).text).toContain("1 document for 1 investor: Solo.");
  });
});

describe("Compliance queue — documents expiring filter", () => {
  it("lists only cases with an identity or company document expiring within 30 days or expired, whatever the case status", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { investorProfile: soon, kycProfile: soonCase } = await createApprovedInvestor();
    await expiringDoc(soon.id, addDaysUtc(today, 30));
    const { investorProfile: past, kycProfile: pastCase } = await createApprovedInvestor();
    await expiringDoc(past.id, addDaysUtc(today, -100));
    const { investorProfile: submitted } = await createUser();
    const submittedCase = await ensureKycProfile(submitted.id, { status: "submitted", submittedAt: new Date() });
    await expiringDoc(submitted.id, addDaysUtc(today, 1));

    const { investorProfile: far } = await createApprovedInvestor();
    await expiringDoc(far.id, addDaysUtc(today, 31));
    const { investorProfile: rejectedDoc } = await createApprovedInvestor();
    await expiringDoc(rejectedDoc.id, addDaysUtc(today, 1), { status: "rejected" });
    const { investorProfile: address } = await createApprovedInvestor();
    await expiringDoc(address.id, addDaysUtc(today, 1), { category: KycDocCategory.address, documentType: KycDocumentType.proof_of_address });
    await createApprovedInvestor();

    const headers = authHeaderFor(compliance.id, { roles: ["compliance_admin"] });
    const all = await request(app).get("/admin/compliance/queue?pageSize=100").set(headers);
    expect(all.body.total).toBe(7);

    const res = await request(app).get("/admin/compliance/queue?documentsExpiring=true&pageSize=100").set(headers);
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { kycId: string }) => i.kycId).sort()).toEqual([soonCase.id, pastCase.id, submittedCase.id].sort());
    expect(res.body.total).toBe(3);

    const approvedOnly = await request(app).get("/admin/compliance/queue?documentsExpiring=true&status=approved&pageSize=100").set(headers);
    expect(approvedOnly.body.items.map((i: { kycId: string }) => i.kycId).sort()).toEqual([soonCase.id, pastCase.id].sort());

    expect((await request(app).get("/admin/compliance/queue?documentsExpiring=yes").set(headers)).status).toBe(422);
  });

  it("is for the compliance roles only, like the rest of the queue", async () => {
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const res = await request(app).get("/admin/compliance/queue?documentsExpiring=true").set(authHeaderFor(finance.id, { roles: ["finance_admin"] }));
    expect(res.status).toBe(403);
  });
});

describe("Recording a document's expiry date (PATCH /admin/compliance/:kycId/documents/:documentId)", () => {
  const patch = (kycId: string, documentId: string, headers: Record<string, string>, body: object) =>
    request(app).patch(`/admin/compliance/${kycId}/documents/${documentId}`).set(headers).send(body);
  const expiryAudits = (documentId: string) => prisma.auditLog.findMany({ where: { entityId: documentId, action: "kyc_document_expiry_date_changed" }, orderBy: { createdAt: "asc" } });
  const detailsOf = (row: { details: string | null }) => JSON.parse(row.details ?? "null");

  async function pendingDoc() {
    const { user, investorProfile, kycProfile } = await createApprovedInvestor();
    const doc = await createKycDocument(investorProfile.id);
    return { user, kycProfile, doc };
  }

  it("is set when verifying, audited with the old and new date, and then alerted by the daily pass", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user, kycProfile, doc } = await pendingDoc();
    const expiry = isoOf(addDaysUtc(today, 20));

    const res = await patch(kycProfile.id, doc.id, authHeaderFor(compliance.id, { roles: ["compliance_admin"] }), { status: "verified", expiryDate: expiry });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "verified", expiryDate: expect.stringContaining(expiry) });

    const audits = await expiryAudits(doc.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].actor).toBe(compliance.id);
    expect(detailsOf(audits[0])).toMatchObject({ oldExpiryDate: null, newExpiryDate: expiry });
    expect(await prisma.auditLog.count({ where: { entityId: doc.id, action: "document_status_update" } })).toBe(1);

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 1, expired: 0 });
    expect((await investorNotices(user.id)).map((n) => n.type)).toEqual(["kyc.document_expiring"]);
  });

  it("can be corrected later by the super admin; a changed date is alerted again, the same date changes nothing, null clears it", async () => {
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const headers = authHeaderFor(superAdmin.id, { roles: ["super_admin"] });
    const { user, kycProfile, doc } = await pendingDoc();
    const first = isoOf(addDaysUtc(today, 10));
    const corrected = isoOf(addDaysUtc(today, 25));

    expect((await patch(kycProfile.id, doc.id, headers, { status: "verified", expiryDate: first })).status).toBe(200);
    await runDocumentExpiryPass(today);

    // A correction alone, on the verified document: status untouched, no status audit entry.
    const verifiedAt = (await prisma.kycDocument.findUniqueOrThrow({ where: { id: doc.id } })).verifiedAt;
    const res = await patch(kycProfile.id, doc.id, headers, { expiryDate: corrected });
    expect(res.status).toBe(200);
    const stored = await prisma.kycDocument.findUniqueOrThrow({ where: { id: doc.id } });
    expect(stored.status).toBe("verified");
    expect(stored.verifiedAt).toEqual(verifiedAt);
    expect(await prisma.auditLog.count({ where: { entityId: doc.id, action: "document_status_update" } })).toBe(1);
    expect((await expiryAudits(doc.id)).map(detailsOf).map((d) => [d.oldExpiryDate, d.newExpiryDate])).toEqual([[null, first], [first, corrected]]);

    expect(await runDocumentExpiryPass(today)).toEqual({ expiringSoon: 1, expired: 0 });
    expect((await investorNotices(user.id)).map((n) => n.type)).toEqual(["kyc.document_expiring", "kyc.document_expiring"]);

    // The date already stored: nothing changes, nothing audited.
    expect((await patch(kycProfile.id, doc.id, headers, { expiryDate: corrected })).status).toBe(200);
    expect(await expiryAudits(doc.id)).toHaveLength(2);

    // null clears it, audited; the document no longer counts.
    expect((await patch(kycProfile.id, doc.id, headers, { expiryDate: null })).status).toBe(200);
    expect((await prisma.kycDocument.findUniqueOrThrow({ where: { id: doc.id } })).expiryDate).toBeNull();
    expect(detailsOf((await expiryAudits(doc.id))[2])).toMatchObject({ oldExpiryDate: corrected, newExpiryDate: null });
  });

  it("refuses a date on a document that is not verified, with a rejection, an empty body, or a date that does not exist", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const headers = authHeaderFor(compliance.id, { roles: ["compliance_admin"] });
    const { kycProfile, doc } = await pendingDoc();
    const expiry = isoOf(addDaysUtc(today, 20));

    expect((await patch(kycProfile.id, doc.id, headers, { expiryDate: expiry })).status).toBe(409);
    expect((await patch(kycProfile.id, doc.id, headers, { status: "rejected", rejectionReason: "Blurry", expiryDate: expiry })).status).toBe(422);
    expect((await patch(kycProfile.id, doc.id, headers, {})).status).toBe(422);
    for (const bad of ["2030-02-30", "31/05/2030", "2030-5-1"]) {
      expect((await patch(kycProfile.id, doc.id, headers, { status: "verified", expiryDate: bad })).status, bad).toBe(422);
    }
    const stored = await prisma.kycDocument.findUniqueOrThrow({ where: { id: doc.id } });
    expect(stored).toMatchObject({ status: "pending", expiryDate: null });
    expect(await expiryAudits(doc.id)).toEqual([]);

    // A rejected document can't be given one either.
    expect((await patch(kycProfile.id, doc.id, headers, { status: "rejected", rejectionReason: "Blurry" })).status).toBe(200);
    expect((await patch(kycProfile.id, doc.id, headers, { expiryDate: expiry })).status).toBe(409);
  });

  it("is for the compliance roles only, and a document of another case is 404", async () => {
    const { kycProfile, doc } = await pendingDoc();
    const { kycProfile: otherCase } = await createApprovedInvestor();
    const body = { status: "verified", expiryDate: isoOf(addDaysUtc(today, 20)) };
    // The admin role has full compliance access; a finance admin has none.
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    expect((await patch(kycProfile.id, doc.id, authHeaderFor(finance.id, { roles: ["finance_admin"] }), body)).status).toBe(403);
    const { user: investor } = await createUser();
    expect((await patch(kycProfile.id, doc.id, authHeaderFor(investor.id), body)).status).toBe(403);

    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    expect((await patch(otherCase.id, doc.id, authHeaderFor(compliance.id, { roles: ["compliance_admin"] }), body)).status).toBe(404);
    expect((await prisma.kycDocument.findUniqueOrThrow({ where: { id: doc.id } })).expiryDate).toBeNull();
  });

  it("the investor sees their document exactly as before (expiryDate was already shown), and nothing about who set it", async () => {
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user, kycProfile, doc } = await pendingDoc();
    const expiry = isoOf(addDaysUtc(today, 20));
    const before = await request(app).get("/kyc/me").set(authHeaderFor(user.id));
    expect(before.status).toBe(200);
    const keysBefore = Object.keys(before.body.documents.find((d: { id: string }) => d.id === doc.id)).sort();

    await patch(kycProfile.id, doc.id, authHeaderFor(compliance.id, { roles: ["compliance_admin"] }), { status: "verified", expiryDate: expiry });

    const after = await request(app).get("/kyc/me").set(authHeaderFor(user.id));
    const shown = after.body.documents.find((d: { id: string }) => d.id === doc.id);
    expect(Object.keys(shown).sort()).toEqual(keysBefore);
    expect(shown.expiryDate).toEqual(expect.stringContaining(expiry));
    expect(JSON.stringify(after.body)).not.toContain(compliance.id);
    expect(JSON.stringify(after.body)).not.toContain(compliance.email);
  });
});

function isoOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}
