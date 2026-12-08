import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject } from "../../src/lib/s3";
import { issueRefreshToken, peekRefreshToken } from "../../src/security/refreshTokens";
import { authHeaderFor } from "../helpers/auth";
import { storeSample } from "../helpers/uploads";
import { postLedgerTransaction, uniqueIdempotencyKey } from "../helpers/ledger";
import { createAdmin, createUser } from "../factories/users";
import { createDraftPackage } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { createKycDocument, createKycReview, createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { createValidatedAccount } from "../factories/bank";
import { createTestTemplate } from "../factories/esign";
import { createAgent } from "../factories/agents";

// Permanent delete of an unsigned draft investment and of a test investor account with no money history: everything that goes with them goes,
// the KYC history through the triggers' own allowance, stored files after the commit, sessions end; every blocker refuses and deletes nothing.

async function admin(roles = ["admin"]) {
  const { user } = await createAdmin({ roles });
  return { user, headers: authHeaderFor(user.id, { roles }) };
}

/** An unsigned draft with a pending envelope, its recipient and a drawn signature uploaded for it (never signed). */
async function unsignedDraft(investorId: string, userId: string) {
  const pkg = await createDraftPackage();
  const investment = await createTestInvestment({ investorId, packageId: pkg.id });
  const template = await createTestTemplate();
  const envelope = await prisma.esignEnvelope.create({
    data: { templateId: template.id, investmentId: investment.id, status: "pending", createdAt: new Date(), recipients: { create: { role: "investor", userId, status: "pending", signingOrder: 1 } } },
  });
  await prisma.investmentEvent.create({ data: { investmentId: investment.id, type: "created", toStatus: "draft", actorKind: "investor", actorId: userId, createdAt: new Date() } });
  const signatureKey = `esign/signatures/${envelope.id}/${randomUUID()}.png`;
  await storeSample(signatureKey, "image/png");
  return { investment, envelope, signatureKey };
}

/** A test investor as onboarding leaves one: a KYC case in review with documents and history but no decision, bank details and their history, a draft. */
async function testInvestor() {
  const { user, investorProfile } = await createUser({ fullName: "Test Person" });
  const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
  const kyc = await ensureKycProfile(investorProfile.id, { status: "under_review" });
  const docKey = `kyc/${investorProfile.id}/applicant/identity/${randomUUID()}-passport.pdf`;
  await storeSample(docKey, "application/pdf");
  await createKycDocument(investorProfile.id, { fileUrl: docKey });
  const sr = await createScreeningResult(kyc.id, { screeningType: "sanctions", result: "clear" });
  const now = new Date();
  await prisma.screeningResultChange.create({ data: { screeningResultId: sr.id, previousResult: "clear", newResult: "clear", reason: "re-run", changedBy: compliance.id, changedAt: now } });
  await prisma.riskLevelOverride.create({ data: { kycProfileId: kyc.id, suggestedLevel: "low", newLevel: "medium", overriddenBy: compliance.id, createdAt: now } });
  await prisma.kycRescreenFlag.create({ data: { kycProfileId: kyc.id, subjectType: "applicant", reason: "party_details_corrected", fields: ["fullName"], raisedBy: user.id, createdAt: now } });
  await prisma.kycEvent.create({ data: { kycProfileId: kyc.id, type: "submitted", createdAt: now } });
  const account = await createValidatedAccount(investorProfile.id, "Test Person");
  await prisma.investingAccountChange.create({
    data: { investingAccountId: account.id, investorId: investorProfile.id, kind: "first_entry", changedFields: ["iban"], newMasked: { iban: "••••5432" }, confirmedBy: user.id, createdAt: now },
  });
  await prisma.notification.create({ data: { userId: user.id, type: "kyc.submitted", channel: "in_app", createdAt: now, updatedAt: now } });
  const agent = await createAgent();
  await prisma.agentReferralLink.create({ data: { investorId: investorProfile.id, agentId: agent.agent.id, source: "referral_code", status: "approved", effectiveFrom: now, createdAt: now } });
  const draft = await unsignedDraft(investorProfile.id, user.id);
  return { user, investorProfile, kyc, compliance, docKey, draft, agent };
}

describe("DELETE /admin/investments/:id (an unsigned draft)", () => {
  it("deletes the draft with its events, envelope and recipient, audits its reference, and removes its signature upload", async () => {
    const a = await admin();
    const { user, investorProfile } = await createUser();
    const { investment, envelope, signatureKey } = await unsignedDraft(investorProfile.id, user.id);

    const preview = await request(app).get(`/admin/investments/${investment.id}/deletion`).set(a.headers);
    expect(preview.body).toMatchObject({ deletable: true, subject: { internalRef: investment.internalRef }, willDelete: { investmentEvents: 1, envelopes: 1, envelopeRecipients: 1 } });
    const res = await request(app).delete(`/admin/investments/${investment.id}`).set(a.headers);
    expect(res.status).toBe(200);
    expect(await prisma.investment.count({ where: { id: investment.id } })).toBe(0);
    expect(await prisma.esignEnvelope.count({ where: { id: envelope.id } })).toBe(0);
    expect(await headObject(signatureKey)).toBeNull();
    const [audit] = await prisma.auditLog.findMany({ where: { entityId: investment.id } });
    expect(audit).toMatchObject({ action: "investment_draft_deleted", entity: "investment" });
    expect(JSON.parse(audit.details!)).toMatchObject({ internalRef: investment.internalRef, principal: "50000.00" });
  });

  it("refuses a signed or non-draft investment and a draft with a support request; a finance admin may not delete", async () => {
    const a = await admin();
    const { user, investorProfile } = await createUser();
    const signed = await unsignedDraft(investorProfile.id, user.id);
    await prisma.esignEnvelope.update({ where: { id: signed.envelope.id }, data: { status: "completed" } });
    const r1 = await request(app).delete(`/admin/investments/${signed.investment.id}`).set(a.headers);
    expect(r1.status).toBe(409);
    expect(r1.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain("INVESTMENT_SIGNED");

    const pkg = await createDraftPackage();
    const funded = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status: "pending_funding" });
    const r2 = await request(app).delete(`/admin/investments/${funded.id}`).set(a.headers);
    expect(r2.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain("INVESTMENT_NOT_DRAFT");

    const asked = await unsignedDraft(investorProfile.id, user.id);
    const now = new Date();
    await prisma.supportTicket.create({ data: { investorId: investorProfile.id, investmentId: asked.investment.id, issueType: "general", subject: "Question", lastMessageAt: now, lastSenderKind: "investor", createdAt: now, updatedAt: now } });
    const r3 = await request(app).delete(`/admin/investments/${asked.investment.id}`).set(a.headers);
    expect(r3.status).toBe(409);
    expect(r3.body.error.details.blockers).toEqual([expect.objectContaining({ code: "INVESTMENT_HAS_SUPPORT_TICKETS" })]);

    const finance = await admin(["finance_admin"]);
    expect((await request(app).delete(`/admin/investments/${asked.investment.id}`).set(finance.headers)).status).toBe(403);
    expect(await headObject(asked.signatureKey)).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { action: "investment_draft_deleted" } })).toBe(0);
  });
});

describe("DELETE /admin/investors/:investorId (a test account with no money history)", () => {
  it("deletes the account, its draft, its whole undecided KYC case and bank history; files go and sessions end", async () => {
    const a = await admin();
    const t = await testInvestor();
    const refresh = await issueRefreshToken(t.user.id, 0);

    const preview = await request(app).get(`/admin/investors/${t.investorProfile.id}/deletion`).set(a.headers);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ deletable: true, subject: { name: "Test Person", kycStatus: "under_review" } });
    expect(preview.body.willDelete).toMatchObject({
      kycDocuments: 1,
      screeningResults: 1,
      screeningResultChanges: 1,
      riskLevelOverrides: 1,
      kycRescreenFlags: 1,
      kycEvents: 1,
      kycProfiles: 1,
      investingAccounts: 1,
      bankChangeHistory: 1,
      agentReferralLinks: 1,
      notifications: 1,
      draftInvestments: 1,
      envelopes: 1,
      investorProfiles: 1,
      users: 1,
    });

    const res = await request(app).delete(`/admin/investors/${t.investorProfile.id}`).set(a.headers);
    expect(res.status).toBe(200);
    expect(await prisma.user.count({ where: { id: t.user.id } })).toBe(0);
    expect(await prisma.kycProfile.count({ where: { id: t.kyc.id } })).toBe(0);
    expect(await prisma.kycRescreenFlag.count({ where: { kycProfileId: t.kyc.id } })).toBe(0);
    expect(await prisma.investingAccountChange.count({ where: { investorId: t.investorProfile.id } })).toBe(0);
    expect(await prisma.investment.count({ where: { id: t.draft.investment.id } })).toBe(0);
    expect(await prisma.agentProfile.count({ where: { id: t.agent.agent.id } })).toBe(1); // the agent stays
    expect(await headObject(t.docKey)).toBeNull();
    expect(await headObject(t.draft.signatureKey)).toBeNull();
    expect(await peekRefreshToken(refresh)).toBeNull();

    const [audit] = await prisma.auditLog.findMany({ where: { entityId: t.investorProfile.id, action: "investor_account_deleted" } });
    expect(audit).toMatchObject({ actor: a.user.id, entity: "investor" });
    expect(JSON.parse(audit.details!)).toMatchObject({ name: "Test Person", userId: t.user.id });
    expect(audit.details).not.toMatch(/@/);

    // The history triggers are untouched for everyone else.
    const other = await testInvestor();
    await expect(prisma.kycRescreenFlag.deleteMany({ where: { kycProfileId: other.kyc.id } })).rejects.toThrow(/append-only/);
  });

  it("refuses a case with any decision, an approved case, a screening match, a ledger account, a support request or a non-draft investment", async () => {
    const a = await admin();
    const expectBlocked = async (investorId: string, code: string) => {
      const res = await request(app).delete(`/admin/investors/${investorId}`).set(a.headers);
      expect(res.status).toBe(409);
      expect(res.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain(code);
      expect(await prisma.investorProfile.count({ where: { id: investorId } })).toBe(1);
    };

    const decided = await testInvestor();
    await createKycReview(decided.kyc.id, { reviewer: decided.compliance.id, decision: "request_more_info" });
    await expectBlocked(decided.investorProfile.id, "INVESTOR_KYC_DECIDED");

    const approved = await testInvestor();
    await prisma.kycProfile.update({ where: { id: approved.kyc.id }, data: { status: "approved", approvedAt: new Date() } });
    await expectBlocked(approved.investorProfile.id, "INVESTOR_KYC_APPROVED");

    const matched = await testInvestor();
    await createScreeningResult(matched.kyc.id, { screeningType: "pep", result: "potential_match" });
    await expectBlocked(matched.investorProfile.id, "INVESTOR_SCREENING_MATCH");

    const withMoney = await testInvestor();
    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey("deletion"),
      type: "deposit_received",
      sourceType: "investment",
      sourceId: withMoney.draft.investment.id,
      postings: [
        { ownerType: "investor", ownerId: withMoney.investorProfile.id, accountType: "pending_deposit", direction: "debit", amount: "10.00" },
        { ownerType: "investor", ownerId: withMoney.investorProfile.id, accountType: "principal", direction: "credit", amount: "10.00" },
      ],
    });
    await expectBlocked(withMoney.investorProfile.id, "INVESTOR_HAS_MONEY_HISTORY");

    const asked = await testInvestor();
    const now = new Date();
    await prisma.supportTicket.create({ data: { investorId: asked.investorProfile.id, issueType: "kyc", subject: "Help", lastMessageAt: now, lastSenderKind: "investor", createdAt: now, updatedAt: now } });
    await expectBlocked(asked.investorProfile.id, "INVESTOR_HAS_SUPPORT_TICKETS");

    const invested = await testInvestor();
    const pkg = await createDraftPackage();
    await createTestInvestment({ investorId: invested.investorProfile.id, packageId: pkg.id, status: "docs_signed" });
    await expectBlocked(invested.investorProfile.id, "INVESTOR_HAS_INVESTMENTS");

    expect(await prisma.auditLog.count({ where: { action: "investor_account_deleted" } })).toBe(0);
    expect(await headObject(decided.docKey)).not.toBeNull();
  });

  it("is for admin | super_admin only (a finance admin may read the directory but not delete)", async () => {
    const t = await testInvestor();
    const finance = await admin(["finance_admin"]);
    expect((await request(app).get(`/admin/investors/${t.investorProfile.id}/deletion`).set(finance.headers)).status).toBe(403);
    expect((await request(app).delete(`/admin/investors/${t.investorProfile.id}`).set(finance.headers)).status).toBe(403);
    expect((await request(app).delete(`/admin/investors/${randomUUID()}`).set((await admin()).headers)).status).toBe(404);
  });
});
