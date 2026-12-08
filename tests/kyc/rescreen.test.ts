import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import { createAdmin, createApprovedBusinessInvestor, createApprovedInvestor, createUser } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createField, createRole, createTestTemplate } from "../factories/esign";
import { createTestInvestment } from "../factories/investments";
import { createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { AE_ACCOUNT, createValidatedAccount } from "../factories/bank";
import { authHeaderFor } from "../helpers/auth";
import { recomputeSuggestedRiskLevel } from "../../src/kyc/risk";

// Re-screening (kyc/rescreen.ts). A change to a detail the investor was screened on (name, identity document type or number, nationality, tax
// ID; a company's signatory name) while signing or on their profile, and a confirmed match on an approved case, flag that person. While a flag
// waits for a newer sanctions and PEP screening: no approval, no new commitment, no activation. Signing is never blocked; the investor is never
// told; compliance (compliance_admin, admin, super_admin) is.

const investorHeaders = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });
const COMMIT = { principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true };

async function minimalTemplate() {
  const template = await createTestTemplate();
  const role = await createRole(template.id, EsignRoleKey.investor, { required: true, signingOrder: 1 });
  await createField(template.id, { templateRoleId: role.id, type: "textbox", fillMode: "auto", dataBinding: "investor.fullName", label: "Name", page: 1, required: false });
  const signature = await createField(template.id, { templateRoleId: role.id, type: "signature", fillMode: "signature", label: "Investor Signature", page: 2, required: true });
  return { template, signature };
}

/** An approved individual (screened clear), with an identity document and a validated account, and a draft investment with a pending envelope. */
async function signingSetup(kind: "individual" | "business" = "individual") {
  const made = kind === "individual" ? await createApprovedInvestor({ fullName: "Aisha Rahman" }) : await createApprovedBusinessInvestor({ fullName: "Aisha Rahman" });
  const { user, investorProfile, kycProfile } = made;
  await prisma.kycProfile.update({ where: { id: kycProfile.id }, data: { taxId: "TAX-KYC-1" } });
  await createScreeningResult(kycProfile.id, { screeningType: "sanctions", result: "clear", createdAt: new Date(Date.now() - 60_000) });
  await createScreeningResult(kycProfile.id, { screeningType: "pep", result: "clear", createdAt: new Date(Date.now() - 60_000) });
  if (kind === "individual") {
    await request(app).patch("/investors/me/agreement-profile").set(investorHeaders(user.id)).send({ identityDocumentType: "passport", identityDocumentNumber: "P1111111" }).expect(200);
  }
  await createValidatedAccount(investorProfile.id, "Aisha Rahman", AE_ACCOUNT);
  const { signature } = await minimalTemplate();
  const pkg = await createPublishedPackageWithAllocations();
  const commit = await request(app).post("/investments").set(investorHeaders(user.id)).send({ packageId: pkg.package.id, ...COMMIT }).expect(201);
  const investmentId = commit.body.investment.id as string;
  const start = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(investorHeaders(user.id)).expect(200);
  return { user, investorProfile, kycProfile, investmentId, envelopeId: start.body.envelope.id as string, signatureFieldId: signature.id };
}

const correct = (userId: string, envelopeId: string, body: Record<string, unknown>) =>
  request(app).patch(`/esign/envelopes/${envelopeId}/party-details`).set(investorHeaders(userId)).send(body);
const flagsOf = (kycProfileId: string) => prisma.kycRescreenFlag.findMany({ where: { kycProfileId }, orderBy: { createdAt: "asc" } });

async function rescreen(kycProfileId: string, subject: { subjectType?: "applicant" | "director"; subjectId?: string } = {}) {
  const admin = await createAdmin({ roles: ["compliance_admin"] });
  for (const screeningType of ["sanctions", "pep"]) {
    const res = await request(app)
      .post(`/admin/compliance/${kycProfileId}/screening`)
      .set(authHeaderFor(admin.user.id, { roles: ["compliance_admin"] }))
      .send({ subjectType: subject.subjectType ?? "applicant", subjectId: subject.subjectId, screeningType, result: "clear" });
    expect(res.status).toBe(201);
  }
}

describe("A correction while signing flags the investor for re-screening", () => {
  it("each screened detail flags on its own (name, document type, document number, nationality, tax ID)", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["fullName", { fullName: "Aisha R. Khan" }],
      ["identityDocumentType", { identityDocumentType: "national_id" }],
      ["identityDocumentNumber", { identityDocumentNumber: "P2222222" }],
      ["nationality", { nationality: "AE" }],
      ["taxId", { taxId: "TAX-NEW-9" }],
    ];
    for (const [field, body] of cases) {
      const s = await signingSetup();
      const res = await correct(s.user.id, s.envelopeId, body);
      expect(res.status, field).toBe(200);
      const flags = await flagsOf(s.kycProfile.id);
      expect(flags, field).toHaveLength(1);
      expect(flags[0]).toMatchObject({ subjectType: "applicant", subjectId: null, reason: "party_details_corrected", fields: [field], raisedBy: s.user.id });
    }
  });

  it("phone, address and next of kin do not", async () => {
    const s = await signingSetup();
    const res = await correct(s.user.id, s.envelopeId, { phone: "+971501234567", address: "22 New Road, Dubai", nextOfKin: { name: "Omar Rahman" } });
    expect(res.status).toBe(200);
    expect(await flagsOf(s.kycProfile.id)).toHaveLength(0);
  });

  it("a company's signatory name flags too", async () => {
    const s = await signingSetup("business");
    expect((await correct(s.user.id, s.envelopeId, { fullName: "Aisha R. Khan" })).status).toBe(200);
    expect((await flagsOf(s.kycProfile.id)).map((f) => f.fields)).toEqual([["fullName"]]);
  });

  it("compliance is told (bell and email rows, the case id only), the audit names fields never values, and the investor sees nothing", async () => {
    const compliance = await createAdmin({ roles: ["compliance_admin"] });
    const admin = await createAdmin({ roles: ["admin"] });
    const finance = await createAdmin({ roles: ["finance_admin"] });
    const s = await signingSetup();
    await correct(s.user.id, s.envelopeId, { fullName: "Aisha R. Khan", identityDocumentNumber: "P3333333" }).expect(200);

    const told = await prisma.notification.findMany({ where: { type: "kyc.rescreen_required" } });
    expect(new Set(told.map((n) => n.userId))).toEqual(new Set([compliance.user.id, admin.user.id]));
    expect(told.map((n) => n.userId)).not.toContain(finance.user.id);
    for (const n of told) expect(n.payload).toEqual({ kycId: s.kycProfile.id });
    expect(await prisma.notification.count({ where: { userId: s.user.id, type: "kyc.rescreen_required" } })).toBe(0);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "kyc_rescreen_required", entityId: s.kycProfile.id } });
    const details = JSON.parse(audit.details ?? "{}");
    expect(details).toMatchObject({ reason: "party_details_corrected", fields: ["fullName", "identityDocumentNumber"], investmentId: s.investmentId, envelopeId: s.envelopeId });
    expect(audit.details).not.toContain("P3333333");
    expect(audit.details).not.toContain("Khan");

    for (const path of ["/kyc/me", `/esign/envelopes/${s.envelopeId}/party-details`, `/investments/${s.investmentId}`]) {
      const res = await request(app).get(path).set(investorHeaders(s.user.id));
      expect(JSON.stringify(res.body), path).not.toMatch(/rescreen|screen/i);
    }
  });

  it("signing is never blocked", async () => {
    const s = await signingSetup();
    await correct(s.user.id, s.envelopeId, { fullName: "Aisha R. Khan" }).expect(200);
    const sign = await request(app)
      .post(`/esign/envelopes/${s.envelopeId}/sign`)
      .set(investorHeaders(s.user.id))
      .send({ witnessPresent: false, values: [{ fieldId: s.signatureFieldId, signature: { method: "typed", text: "A. Khan" } }] });
    expect(sign.status).toBe(200);
  });
});

describe("A change on the investor's profile flags them too", () => {
  it("a changed identity document number: audited (last four only) and flagged; a first entry and next of kin are not", async () => {
    const { user, kycProfile } = await createApprovedInvestor();
    const patch = (body: Record<string, unknown>) => request(app).patch("/investors/me/agreement-profile").set(investorHeaders(user.id)).send(body);
    await patch({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" }).expect(200);
    await patch({ nextOfKin: { name: "Omar Rahman" } }).expect(200);
    expect(await flagsOf(kycProfile.id)).toHaveLength(0);

    await patch({ identityDocumentNumber: "P7654321" }).expect(200);
    expect((await flagsOf(kycProfile.id)).map((f) => f.fields)).toEqual([["identityDocumentNumber"]]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "investor_identity_details_changed" } });
    expect(audit.details).not.toContain("P1234567");
    expect(audit.details).not.toContain("P7654321");
    expect(JSON.parse(audit.details ?? "{}")).toMatchObject({ fields: ["identityDocumentNumber"], identityDocumentNumberBefore: "••••4567", identityDocumentNumberAfter: "••••4321" });
  });

  it("a case still in draft is not flagged", async () => {
    const { user, investorProfile } = await createUser();
    const kyc = await ensureKycProfile(investorProfile.id);
    const patch = (body: Record<string, unknown>) => request(app).patch("/investors/me/agreement-profile").set(investorHeaders(user.id)).send(body);
    await patch({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" }).expect(200);
    await patch({ identityDocumentNumber: "P7654321" }).expect(200);
    expect(await flagsOf(kyc.id)).toHaveLength(0);
  });

  it("a case waiting for its second approver goes back to under review", async () => {
    const { user, investorProfile } = await createUser();
    const kyc = await ensureKycProfile(investorProfile.id, { isPep: true, kycType: "individual", status: "under_review" });
    await createScreeningResult(kyc.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(kyc.id, { screeningType: "pep", result: "clear" });
    await recomputeSuggestedRiskLevel(prisma, kyc.id);
    const patch = (body: Record<string, unknown>) => request(app).patch("/investors/me/agreement-profile").set(investorHeaders(user.id)).send(body);
    await patch({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" }).expect(200);
    const first = await createAdmin({ roles: ["compliance_admin"] });
    const approved = await request(app)
      .post(`/admin/compliance/${kyc.id}/decision`)
      .set(authHeaderFor(first.user.id, { roles: ["compliance_admin"] }))
      .send({ decision: "approve", notes: "ok", highRiskJustification: "PEP, clear" });
    expect(approved.body.status).toBe("awaiting_second_approval");

    await patch({ identityDocumentNumber: "P7654321" }).expect(200);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: kyc.id } })).status).toBe("under_review");
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approved.body.approvalRequestId } })).status).toBe("withdrawn");
  });
});

describe("While a flag waits", () => {
  it("the case cannot be approved: rescreen_required for sanctions and PEP, until both are recorded after it", async () => {
    const { user, investorProfile } = await createUser();
    const kyc = await ensureKycProfile(investorProfile.id, { kycType: "individual", status: "under_review" });
    await createScreeningResult(kyc.id, { screeningType: "sanctions", result: "clear", createdAt: new Date(Date.now() - 60_000) });
    await createScreeningResult(kyc.id, { screeningType: "pep", result: "clear", createdAt: new Date(Date.now() - 60_000) });
    await prisma.kycRescreenFlag.create({ data: { kycProfileId: kyc.id, subjectType: "applicant", reason: "party_details_corrected", fields: ["fullName"], raisedBy: user.id, createdAt: new Date(Date.now() - 30_000) } });
    const admin = await createAdmin({ roles: ["compliance_admin"] });
    const approve = () => request(app).post(`/admin/compliance/${kyc.id}/decision`).set(authHeaderFor(admin.user.id, { roles: ["compliance_admin"] })).send({ decision: "approve", notes: "ok" });

    const blocked = await approve();
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details.blockers.filter((b: { reason: string }) => b.reason === "rescreen_required").map((b: { screeningType: string }) => b.screeningType).sort()).toEqual(["pep", "sanctions"]);

    const page = await request(app).get(`/admin/compliance/${kyc.id}`).set(authHeaderFor(admin.user.id, { roles: ["compliance_admin"] }));
    expect(page.body.rescreenFlags).toEqual([expect.objectContaining({ reason: "party_details_corrected", fields: ["fullName"], pending: true })]);
    const queue = await request(app).get("/admin/compliance/queue").set(authHeaderFor(admin.user.id, { roles: ["compliance_admin"] }));
    expect(queue.body.items.find((i: { kycId: string }) => i.kycId === kyc.id).rescreenRequired).toBe(true);

    // A sanctions and a PEP screening recorded after the flag satisfy it.
    await rescreen(kyc.id);
    expect((await approve()).status).toBe(200);
  });

  it("no new commitment (409, a message that says nothing about why), until the investor is screened again", async () => {
    const s = await signingSetup();
    await correct(s.user.id, s.envelopeId, { fullName: "Aisha R. Khan" }).expect(200);
    const pkg = await createPublishedPackageWithAllocations();
    const refused = await request(app).post("/investments").set(investorHeaders(s.user.id)).send({ packageId: pkg.package.id, ...COMMIT });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("We can't start a new investment on your account at the moment. Please contact support.");
    expect(refused.body.error.message).not.toMatch(/screen|compliance|sanction/i);

    await rescreen(s.kycProfile.id);
    expect((await request(app).post("/investments").set(investorHeaders(s.user.id)).send({ packageId: pkg.package.id, ...COMMIT })).status).toBe(201);
  });

  it("no activation (the approval is refused and nothing moves), until the investor is screened again", async () => {
    const { user, investorProfile, kycProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, principal: "50000.00", status: "pending_funding" });
    const finance = await createAdmin({ roles: ["finance_admin"] });
    const funds = await request(app).post(`/investments/${investment.id}/dev/funds-received`).set(authHeaderFor(finance.user.id, { roles: ["finance_admin"] })).send({ amountReceived: "50000.00" });
    expect(funds.status).toBe(200);
    await prisma.kycRescreenFlag.create({ data: { kycProfileId: kycProfile.id, subjectType: "applicant", reason: "party_details_corrected", fields: ["taxId"], raisedBy: user.id, createdAt: new Date() } });

    const checker = await createAdmin({ roles: ["admin"] });
    const approve = () => request(app).post(`/admin/approvals/${funds.body.approvalRequest.id}/approve`).set(authHeaderFor(checker.user.id, { roles: ["admin"] })).send({});
    const refused = await approve();
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/screen this investor again/);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).not.toBe("active");
    expect(await prisma.investmentAllocation.count({ where: { investmentId: investment.id } })).toBe(0);

    await rescreen(kycProfile.id);
    expect((await approve()).status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("active");
  });
});

describe("A confirmed match on an approved case", () => {
  it("recorded: the case stays approved, the person is flagged, compliance is told, commits wait", async () => {
    const compliance = await createAdmin({ roles: ["compliance_admin"] });
    const { user, kycProfile } = await createApprovedInvestor();
    const res = await request(app)
      .post(`/admin/compliance/${kycProfile.id}/screening`)
      .set(authHeaderFor(compliance.user.id, { roles: ["compliance_admin"] }))
      .send({ subjectType: "applicant", screeningType: "sanctions", result: "confirmed_match" });
    expect(res.status).toBe(201);

    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycProfile.id } })).status).toBe("approved");
    expect(await flagsOf(kycProfile.id)).toEqual([expect.objectContaining({ reason: "confirmed_match_after_approval", subjectType: "applicant", screeningResultId: res.body.screeningResult.id, fields: [] })]);
    expect(await prisma.notification.count({ where: { userId: compliance.user.id, type: "kyc.rescreen_required", channel: "in_app" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(0);
    const pkg = await createPublishedPackageWithAllocations();
    expect((await request(app).post("/investments").set(investorHeaders(user.id)).send({ packageId: pkg.package.id, ...COMMIT })).status).toBe(409);
  });

  it("changed to a confirmed match on an approved case: flagged the same way; a match on a case under review flags nothing", async () => {
    const compliance = await createAdmin({ roles: ["compliance_admin"] });
    const headers = authHeaderFor(compliance.user.id, { roles: ["compliance_admin"] });
    const { kycProfile } = await createApprovedInvestor();
    const potential = await createScreeningResult(kycProfile.id, { screeningType: "pep", result: "potential_match" });
    const res = await request(app).patch(`/admin/compliance/${kycProfile.id}/screening/${potential.id}`).set(headers).send({ result: "confirmed_match", reason: "Same person" });
    expect(res.status).toBe(200);
    expect((await flagsOf(kycProfile.id)).map((f) => f.screeningResultId)).toEqual([potential.id]);

    const { investorProfile } = await createUser();
    const open = await ensureKycProfile(investorProfile.id, { status: "under_review" });
    await request(app).post(`/admin/compliance/${open.id}/screening`).set(headers).send({ subjectType: "applicant", screeningType: "sanctions", result: "confirmed_match" }).expect(201);
    expect(await flagsOf(open.id)).toHaveLength(0);
  });
});
