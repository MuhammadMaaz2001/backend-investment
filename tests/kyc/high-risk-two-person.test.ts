import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { recomputeSuggestedRiskLevel } from "../../src/kyc/risk";
import { createAdmin, createUser } from "../factories/users";
import { createKycDocument, createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor, bareAuthHeaderFor } from "../helpers/auth";
import { getOpenApiDocument } from "../helpers/openapi";

// Two-person approval of a High-risk KYC case (kyc/approval.ts): two different people from compliance_admin, admin and super_admin. The first
// approver's decision leaves the case awaiting_second_approval (the investor still reads under_review) and raises kyc:approve_high_risk; a
// different person confirms it; the first can never. The super admin may approve alone with a fresh authenticator code.

type Person = { id: string; roles: string[] };
const as = (p: Person) => authHeaderFor(p.id, { roles: p.roles });

async function person(role: string): Promise<Person> {
  const { user } = await createAdmin({ roles: [role] });
  return { id: user.id, roles: [role] };
}

/** A case under review, screened clear, whose investor declared they are politically exposed: High risk. */
async function highRiskCase(extra: Record<string, unknown> = {}) {
  const { user, investorProfile } = await createUser();
  const profile = await ensureKycProfile(investorProfile.id, { isPep: true, kycType: "individual", status: "under_review", submittedAt: new Date(), ...extra });
  await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
  await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
  await recomputeSuggestedRiskLevel(prisma, profile.id);
  await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { kycStatus: "under_review" } });
  return { user, investorProfile, profile };
}

const decide = (kycId: string, p: Person, body: Record<string, unknown>, headers = as(p)) =>
  request(app).post(`/admin/compliance/${kycId}/decision`).set(headers).send(body);
const approveHighRisk = (kycId: string, p: Person, headers = as(p)) =>
  decide(kycId, p, { decision: "approve", notes: "Your application is approved", highRiskJustification: "PEP declared; screening clear; funds verified" }, headers);
const confirm = (requestId: string, p: Person, headers = as(p)) => request(app).post(`/admin/approvals/${requestId}/approve`).set(headers).send({});
const rejectRequest = (requestId: string, p: Person) => request(app).post(`/admin/approvals/${requestId}/reject`).set(as(p)).send({ remarks: "Source of funds needs another look" });

async function caseState(kycId: string) {
  const kyc = await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycId }, include: { investor: { include: { user: true } } } });
  return { status: kyc.status, pending: kyc.pendingApprovalRequestId, investorStatus: kyc.investor.kycStatus, userStatus: kyc.investor.user.status };
}

describe("High-risk KYC: the first approval", () => {
  it("leaves the case waiting for a second person; the investor sees under review and is told nothing", async () => {
    const { user, profile } = await highRiskCase();
    const first = await person("compliance_admin");
    const other = await person("compliance_admin");
    const finance = await person("finance_admin");

    const res = await approveHighRisk(profile.id, first);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("awaiting_second_approval");
    const requestId = res.body.approvalRequestId as string;

    expect(await caseState(profile.id)).toMatchObject({ status: "awaiting_second_approval", pending: requestId, investorStatus: "under_review" });
    expect(await prisma.kycReview.count({ where: { kycProfileId: profile.id } })).toBe(0);
    const request_ = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(request_).toMatchObject({ entityType: "kyc", action: "approve_high_risk", entityId: profile.id, maker: first.id, status: "pending" });

    // The investor: no notice, and their KYC reads under review.
    expect(await prisma.notification.count({ where: { userId: user.id, type: "kyc.approved" } })).toBe(0);
    const me = await request(app).get("/kyc/me").set(authHeaderFor(user.id));
    expect(me.body.status).toBe("under_review");
    expect(me.body.kycProfile.status).toBe("under_review");
    expect(JSON.stringify(me.body)).not.toContain("awaiting_second_approval");

    // Every other compliance person is asked; the first approver and a finance admin are not.
    const asked = await prisma.notification.findMany({ where: { type: "kyc.second_approval_needed" }, select: { userId: true } });
    const askedIds = asked.map((n) => n.userId);
    expect(askedIds).toContain(other.id);
    expect(askedIds).not.toContain(first.id);
    expect(askedIds).not.toContain(finance.id);

    const audits = await prisma.auditLog.findMany({ where: { entityId: profile.id, action: "kyc_high_risk_approval_raised" } });
    expect(audits).toHaveLength(1);
  });

  it("still needs a written justification (400), and the case is unchanged", async () => {
    const { profile } = await highRiskCase();
    const first = await person("compliance_admin");
    const res = await decide(profile.id, first, { decision: "approve", notes: "ok" });
    expect(res.status).toBe(400);
    expect((await caseState(profile.id)).status).toBe("under_review");
  });

  it("cannot be approved again while it waits (409)", async () => {
    const { profile } = await highRiskCase();
    const first = await person("compliance_admin");
    expect((await approveHighRisk(profile.id, first)).status).toBe(200);
    const again = await approveHighRisk(profile.id, await person("compliance_admin"));
    expect(again.status).toBe(409);
    expect(await prisma.approvalRequest.count({ where: { entityId: profile.id, status: "pending" } })).toBe(1);
  });
});

describe("High-risk KYC: the second person", () => {
  it("the first approver can never confirm", async () => {
    const { profile } = await highRiskCase();
    const first = await person("compliance_admin");
    const { body } = await approveHighRisk(profile.id, first);
    const res = await confirm(body.approvalRequestId, first);
    expect(res.status).toBe(403);
    expect((await caseState(profile.id)).status).toBe("awaiting_second_approval");
  });

  it("an admin (full compliance access) confirms a compliance admin's approval: the case is approved, with both people recorded", async () => {
    const { user, profile } = await highRiskCase();
    const first = await person("compliance_admin");
    const second = await person("admin");
    const { body } = await approveHighRisk(profile.id, first);

    const res = await confirm(body.approvalRequestId, second);
    expect(res.status).toBe(200);
    expect(await caseState(profile.id)).toMatchObject({ status: "approved", pending: null, investorStatus: "approved", userStatus: "active" });

    const review = await prisma.kycReview.findFirstOrThrow({ where: { kycProfileId: profile.id } });
    expect(review).toMatchObject({ decision: "approve", reviewer: first.id, confirmedBy: second.id, approvalRequestId: body.approvalRequestId, highRiskJustification: "PEP declared; screening clear; funds verified" });
    expect(review.confirmedAt).not.toBeNull();

    const decision = await prisma.auditLog.findFirstOrThrow({ where: { entityId: profile.id, action: "kyc_decision" } });
    expect(decision.actor).toBe(second.id);
    expect(JSON.parse(decision.details ?? "{}")).toMatchObject({ decision: "approve", approvalRequestId: body.approvalRequestId, firstApproverId: first.id, confirmedById: second.id });
    expect(await prisma.notification.count({ where: { userId: user.id, type: "kyc.approved", channel: "in_app" } })).toBe(1); // and one email

    // The case page names the confirmer; the investor sees only the decision and its notes.
    const page = await request(app).get(`/admin/compliance/${profile.id}`).set(as(first));
    expect(page.body.reviews[0].confirmedBy.id).toBe(second.id);
    const me = await request(app).get("/kyc/me").set(authHeaderFor(user.id));
    expect(Object.keys(me.body.reviews[0])).toEqual(["decision", "notes", "createdAt"]);
  });

  it("the super admin may confirm someone else's approval", async () => {
    const { profile } = await highRiskCase();
    const first = await person("admin");
    const superAdmin = await person("super_admin");
    const { body } = await approveHighRisk(profile.id, first);
    expect((await confirm(body.approvalRequestId, superAdmin)).status).toBe(200);
    const review = await prisma.kycReview.findFirstOrThrow({ where: { kycProfileId: profile.id } });
    expect(review).toMatchObject({ reviewer: first.id, confirmedBy: superAdmin.id });
  });

  it("a finance admin can neither confirm nor read what the first approver wrote", async () => {
    const { profile } = await highRiskCase();
    const first = await person("compliance_admin");
    const finance = await person("finance_admin");
    const { body } = await approveHighRisk(profile.id, first);
    expect((await confirm(body.approvalRequestId, finance)).status).toBe(403);
    const detail = await request(app).get(`/admin/approvals/${body.approvalRequestId}`).set(as(finance));
    expect(JSON.stringify(detail.body)).not.toContain("PEP declared; screening clear");
  });

  it("rejecting the request sends the case back to under review at once; the investor is not told", async () => {
    const { user, profile } = await highRiskCase();
    const first = await person("compliance_admin");
    const { body } = await approveHighRisk(profile.id, first);
    const res = await rejectRequest(body.approvalRequestId, await person("compliance_admin"));
    expect(res.status).toBe(200);
    expect(await caseState(profile.id)).toMatchObject({ status: "under_review", pending: null, investorStatus: "under_review" });
    expect(await prisma.kycReview.count({ where: { kycProfileId: profile.id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(0);
    // Queue and dashboard read it as under review with no special handling.
    const queue = await request(app).get("/admin/compliance/queue?awaitingReview=true").set(as(first));
    expect(queue.body.items.map((i: { kycId: string }) => i.kycId)).toContain(profile.id);
  });

  it("the first approver may withdraw it: the case goes back to under review", async () => {
    const { profile } = await highRiskCase();
    const first = await person("compliance_admin");
    const { body } = await approveHighRisk(profile.id, first);
    const res = await request(app).post(`/admin/approvals/${body.approvalRequestId}/withdraw`).set(as(first)).send({ reason: "I want to look again" });
    expect(res.status).toBe(200);
    expect(await caseState(profile.id)).toMatchObject({ status: "under_review", pending: null });
  });

  it("confirming re-runs the safety net: a blocking screening that slipped in refuses the confirmation and approves nothing", async () => {
    const { profile } = await highRiskCase();
    const first = await person("compliance_admin");
    const { body } = await approveHighRisk(profile.id, first);
    // Written directly (bypassing the service, which would have withdrawn the request).
    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "potential_match", createdAt: new Date(Date.now() + 1000) });
    const res = await confirm(body.approvalRequestId, await person("compliance_admin"));
    expect([409, 422]).toContain(res.status);
    expect((await caseState(profile.id)).status).toBe("awaiting_second_approval");
    expect(await prisma.kycReview.count({ where: { kycProfileId: profile.id } })).toBe(0);
  });
});

describe("High-risk KYC: anything that changes the case while it waits withdraws the second approval", () => {
  async function waiting() {
    const c = await highRiskCase();
    const first = await person("compliance_admin");
    const { body } = await approveHighRisk(c.profile.id, first);
    return { ...c, first, requestId: body.approvalRequestId as string };
  }
  const withdrawn = async (requestId: string) => (await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status;

  it("recording a screening", async () => {
    const { profile, first, requestId } = await waiting();
    const res = await request(app).post(`/admin/compliance/${profile.id}/screening`).set(as(first)).send({ subjectType: "applicant", screeningType: "adverse_media", result: "clear" });
    expect(res.status).toBe(201);
    expect(await withdrawn(requestId)).toBe("withdrawn");
    expect(await caseState(profile.id)).toMatchObject({ status: "under_review", pending: null });
  });

  it("a document decision", async () => {
    const { investorProfile, profile, first, requestId } = await waiting();
    const doc = await createKycDocument(investorProfile.id);
    const res = await request(app).patch(`/admin/compliance/${profile.id}/documents/${doc.id}`).set(as(first)).send({ status: "verified" });
    expect(res.status).toBe(200);
    expect(await withdrawn(requestId)).toBe("withdrawn");
  });

  it("a reject decision: the request is withdrawn and the case is rejected", async () => {
    const { profile, requestId } = await waiting();
    const other = await person("admin");
    const res = await decide(profile.id, other, { decision: "reject", notes: "We cannot accept this application" });
    expect(res.status).toBe(200);
    expect(await withdrawn(requestId)).toBe("withdrawn");
    expect(await caseState(profile.id)).toMatchObject({ status: "rejected", pending: null, investorStatus: "rejected" });
  });
});

describe("High-risk KYC: the super admin acting alone", () => {
  it("approves at once with a fresh authenticator code; the review records no confirmer", async () => {
    const { user, profile } = await highRiskCase();
    const superAdmin = await person("super_admin");
    const res = await approveHighRisk(profile.id, superAdmin);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("approved");
    expect(await caseState(profile.id)).toMatchObject({ status: "approved", pending: null, investorStatus: "approved" });
    const review = await prisma.kycReview.findFirstOrThrow({ where: { kycProfileId: profile.id } });
    expect(review).toMatchObject({ reviewer: superAdmin.id, confirmedBy: null, approvalRequestId: res.body.approvalRequestId });
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: res.body.approvalRequestId } })).directBySuperAdmin).toBe(true);
    expect(await prisma.notification.count({ where: { userId: user.id, type: "kyc.approved", channel: "in_app" } })).toBe(1); // and one email
  });

  it("without the code: 403 STEP_UP_REQUIRED and nothing changes", async () => {
    const { profile } = await highRiskCase();
    const superAdmin = await person("super_admin");
    const res = await approveHighRisk(profile.id, superAdmin, bareAuthHeaderFor(superAdmin.id, { roles: ["super_admin"] }));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("STEP_UP_REQUIRED");
    expect(await caseState(profile.id)).toMatchObject({ status: "under_review", pending: null });
    expect(await prisma.approvalRequest.count({ where: { entityId: profile.id } })).toBe(0);
  });

  it("confirming another person's approval also needs the code (the request says so)", async () => {
    const { profile } = await highRiskCase();
    const { body } = await approveHighRisk(profile.id, await person("compliance_admin"));
    const superAdmin = await person("super_admin");
    const detail = await request(app).get(`/admin/approvals/${body.approvalRequestId}`).set(as(superAdmin));
    expect(detail.body.approvalRequest?.viewerNeedsStepUp ?? detail.body.viewerNeedsStepUp).toBe(true);
    const res = await confirm(body.approvalRequestId, superAdmin, bareAuthHeaderFor(superAdmin.id, { roles: ["super_admin"] }));
    expect(res.status).toBe(403);
  });
});

describe("Risk: a confirmed match ever recorded keeps a case High, and High is a floor", () => {
  async function clearedMatchCase() {
    const { investorProfile } = await createUser();
    const profile = await ensureKycProfile(investorProfile.id, { kycType: "individual", status: "under_review", submittedAt: new Date() });
    const admin = await person("compliance_admin");
    const recorded = await request(app).post(`/admin/compliance/${profile.id}/screening`).set(as(admin)).send({ subjectType: "applicant", screeningType: "sanctions", result: "confirmed_match" });
    expect(recorded.status).toBe(201);
    expect(recorded.body.riskLevel).toBe("high");
    const changed = await request(app)
      .patch(`/admin/compliance/${profile.id}/screening/${recorded.body.screeningResult.id}`)
      .set(as(admin))
      .send({ result: "clear", reason: "A different person with the same name" });
    expect(changed.status).toBe(200);
    await request(app).post(`/admin/compliance/${profile.id}/screening`).set(as(admin)).send({ subjectType: "applicant", screeningType: "pep", result: "clear" }).expect(201);
    return { profile, admin, changed };
  }

  it("a cleared confirmed match stays High risk and needs two people", async () => {
    const { profile, admin, changed } = await clearedMatchCase();
    expect(changed.body.riskLevel).toBe("high");
    const res = await approveHighRisk(profile.id, admin);
    expect(res.body.status).toBe("awaiting_second_approval");
  });

  it("an override below High is refused (409) for a cleared match and for a declared PEP; raising stays allowed", async () => {
    const { profile, admin } = await clearedMatchCase();
    const low = await request(app).patch(`/admin/compliance/${profile.id}/risk-level`).set(as(admin)).send({ level: "low", reason: "Cleared" });
    expect(low.status).toBe(409);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: profile.id } })).riskLevel).toBe("high");

    const pep = await highRiskCase();
    const medium = await request(app).patch(`/admin/compliance/${pep.profile.id}/risk-level`).set(as(admin)).send({ level: "medium", reason: "Minor office" });
    expect(medium.status).toBe(409);
    const high = await request(app).patch(`/admin/compliance/${pep.profile.id}/risk-level`).set(as(admin)).send({ level: "high" });
    expect(high.status).toBe(200);
  });

  it("an earlier override below High no longer holds once the case is judged again", async () => {
    const pep = await highRiskCase();
    // An override stored before the floor existed.
    await prisma.kycProfile.update({ where: { id: pep.profile.id }, data: { riskLevel: "low", riskLevelOverridden: true } });
    const res = await approveHighRisk(pep.profile.id, await person("compliance_admin"));
    expect(res.body.status).toBe("awaiting_second_approval");
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: pep.profile.id } })).riskLevel).toBe("high");
  });
});

describe("Low and Medium cases keep one approval", () => {
  it("approved at once, no request, no confirmer", async () => {
    const { investorProfile } = await createUser();
    const profile = await ensureKycProfile(investorProfile.id, { kycType: "individual", status: "under_review" });
    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
    const res = await decide(profile.id, await person("admin"), { decision: "approve", notes: "Approved" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "approved", approvalRequestId: null });
    expect(await prisma.approvalRequest.count({ where: { entityId: profile.id } })).toBe(0);
    expect((await prisma.kycReview.findFirstOrThrow({ where: { kycProfileId: profile.id } })).confirmedBy).toBeNull();
  });
});

describe("Decisions run under the case lock, only from a status that can take them", () => {
  async function clearCase(status: string) {
    const { investorProfile } = await createUser();
    const profile = await ensureKycProfile(investorProfile.id, { kycType: "individual", status });
    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
    return profile;
  }

  it("refuses any decision on a draft, an approved, a rejected and a more-information case (409, nothing written)", async () => {
    const admin = await person("compliance_admin");
    for (const status of ["draft", "approved", "rejected", "more_info_requested"]) {
      const profile = await clearCase(status);
      for (const decision of ["approve", "reject", "request_more_info"]) {
        const res = await decide(profile.id, admin, { decision, notes: "x" });
        expect(res.status, `${status} ${decision}`).toBe(409);
      }
      expect(await prisma.kycReview.count({ where: { kycProfileId: profile.id } })).toBe(0);
    }
  });

  it("two approvals at the same moment: exactly one is recorded", async () => {
    const profile = await clearCase("under_review");
    const [a, b] = await Promise.all([decide(profile.id, await person("compliance_admin"), { decision: "approve", notes: "a" }), decide(profile.id, await person("admin"), { decision: "approve", notes: "b" })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await prisma.kycReview.count({ where: { kycProfileId: profile.id } })).toBe(1);
  });

  it("recording a screening is audited", async () => {
    const profile = await clearCase("under_review");
    const admin = await person("admin");
    const res = await request(app).post(`/admin/compliance/${profile.id}/screening`).set(as(admin)).send({ subjectType: "applicant", screeningType: "adverse_media", result: "clear" });
    expect(res.status).toBe(201);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "screening_recorded", entityId: res.body.screeningResult.id } });
    expect(audit.actor).toBe(admin.id);
    expect(JSON.parse(audit.details ?? "{}")).toEqual({ kycProfileId: profile.id, subjectType: "applicant", subjectId: null, screeningType: "adverse_media", result: "clear" });
  });
});

describe("The database holds the rules", () => {
  it("a review's confirmer is never its reviewer; the investor's status never carries the internal step; a waiting case names its request", async () => {
    const { profile } = await highRiskCase();
    const admin = await person("compliance_admin");
    const req = await prisma.approvalRequest.create({ data: { entityType: "kyc", entityId: profile.id, action: "approve_high_risk", maker: admin.id, status: "approved", createdAt: new Date() } });
    await expect(
      prisma.kycReview.create({ data: { kycProfileId: profile.id, reviewer: admin.id, decision: "approve", approvalRequestId: req.id, confirmedBy: admin.id, confirmedAt: new Date(), createdAt: new Date() } }),
    ).rejects.toThrow();
    await expect(prisma.investorProfile.update({ where: { id: profile.investorId }, data: { kycStatus: "awaiting_second_approval" } })).rejects.toThrow();
    await expect(prisma.kycProfile.update({ where: { id: profile.id }, data: { status: "awaiting_second_approval", pendingApprovalRequestId: null } })).rejects.toThrow();
  });

  it("reviews, screening changes, risk overrides and re-screen flags are append-only", async () => {
    const { profile } = await highRiskCase();
    const admin = await person("compliance_admin");
    const review = await prisma.kycReview.create({ data: { kycProfileId: profile.id, reviewer: admin.id, decision: "reject", notes: "n", createdAt: new Date() } });
    const sr = await createScreeningResult(profile.id, { screeningType: "adverse_media", result: "potential_match" });
    const change = await prisma.screeningResultChange.create({ data: { screeningResultId: sr.id, previousResult: "potential_match", newResult: "clear", reason: "r", changedBy: admin.id, changedAt: new Date() } });
    const override = await prisma.riskLevelOverride.create({ data: { kycProfileId: profile.id, suggestedLevel: "high", newLevel: "high", overriddenBy: admin.id, createdAt: new Date() } });
    const flag = await prisma.kycRescreenFlag.create({ data: { kycProfileId: profile.id, subjectType: "applicant", reason: "party_details_corrected", fields: ["fullName"], raisedBy: admin.id, createdAt: new Date() } });

    await expect(prisma.kycReview.update({ where: { id: review.id }, data: { notes: "changed" } })).rejects.toThrow(/append-only/);
    await expect(prisma.kycReview.delete({ where: { id: review.id } })).rejects.toThrow(/append-only/);
    await expect(prisma.screeningResultChange.update({ where: { id: change.id }, data: { reason: "x" } })).rejects.toThrow(/append-only/);
    await expect(prisma.screeningResultChange.delete({ where: { id: change.id } })).rejects.toThrow(/append-only/);
    await expect(prisma.riskLevelOverride.update({ where: { id: override.id }, data: { reason: "x" } })).rejects.toThrow(/append-only/);
    await expect(prisma.riskLevelOverride.delete({ where: { id: override.id } })).rejects.toThrow(/append-only/);
    await expect(prisma.kycRescreenFlag.update({ where: { id: flag.id }, data: { fields: ["taxId"] } })).rejects.toThrow(/append-only/);
    await expect(prisma.kycRescreenFlag.delete({ where: { id: flag.id } })).rejects.toThrow(/append-only/);
  });
});

describe("The contract", () => {
  it("the investor's KYC status enum never lists the internal step; the admin queue and decision do", async () => {
    const { body } = await getOpenApiDocument();
    const investorStatus = body.components.schemas.KycProfileInvestor.properties.status.enum as string[];
    expect(investorStatus).not.toContain("awaiting_second_approval");
    expect(investorStatus).toContain("under_review");
    expect(JSON.stringify(body.paths["/kyc/me"])).not.toContain("awaiting_second_approval");
    expect(JSON.stringify(body.paths["/admin/compliance/{kycId}/decision"])).toContain("awaiting_second_approval");
  });
});
