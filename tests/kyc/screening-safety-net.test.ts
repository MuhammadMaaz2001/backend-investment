import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createApprovedInvestor, createUser } from "../factories/users";
import {
  createBeneficialOwner,
  createBusinessKycWithCompany,
  createDirector,
  createScreeningResult,
  createUboRecord,
  ensureKycProfile,
} from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

async function approve(kycId: string, adminUserId: string, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`/admin/compliance/${kycId}/decision`)
    .set(authHeaderFor(adminUserId, { roles: ["compliance_admin"] }))
    .send({ decision: "approve", notes: "Looks fine", ...body });
}

// Section 3 — the approval safety net enforced on C4's approve decision. Reject and
// request_more_info are deliberately never checked against these rules (see the last test).
describe("Approval safety net (C4 approve)", () => {
  it("refuses approval when a subject has an effective sanctions confirmed_match", async () => {
    const { user, investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id, { status: "under_review" });

    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "confirmed_match" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });

    const res = await approve(profile.id, admin.id);

    expect(res.status).toBe(422);
    expect(res.body.error.details.blockers).toContainEqual(
      expect.objectContaining({ subjectType: "applicant", screeningType: "sanctions", reason: "sanctions_confirmed_match" }),
    );
  });

  it("refuses approval when any screening type has an effective potential_match", async () => {
    const { user, investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id, { status: "under_review" });

    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "potential_match" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "potential_match" });
    await createScreeningResult(profile.id, { screeningType: "adverse_media", result: "potential_match" });

    const res = await approve(profile.id, admin.id);

    expect(res.status).toBe(422);
    const reasons = res.body.error.details.blockers.filter((b: { reason: string }) => b.reason === "potential_match");
    const types = reasons.map((b: { screeningType: string }) => b.screeningType).sort();
    expect(types).toEqual(["adverse_media", "pep", "sanctions"]);
  });

  it("refuses approval when a business case is missing a director's PEP result", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const { profile, companyKyc } = await createBusinessKycWithCompany(investorProfile.id, { status: "under_review" });
    const director = await createDirector(companyKyc.id);

    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
    await createScreeningResult(profile.id, {
      subjectType: "director",
      subjectId: director.id,
      screeningType: "sanctions",
      result: "clear",
    });
    // Deliberately no PEP result for the director.

    const res = await approve(profile.id, admin.id);

    expect(res.status).toBe(422);
    expect(res.body.error.details.blockers).toContainEqual(
      expect.objectContaining({
        subjectType: "director",
        subjectId: director.id,
        screeningType: "pep",
        reason: "missing_screening",
      }),
    );
  });

  it("refuses approval when a business case is missing a UBO's sanctions result", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const { profile, companyKyc } = await createBusinessKycWithCompany(investorProfile.id, { status: "under_review" });
    const ubo = await createUboRecord(companyKyc.id);

    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
    await createScreeningResult(profile.id, {
      subjectType: "ubo",
      subjectId: ubo.id,
      screeningType: "pep",
      result: "clear",
    });
    // Deliberately no sanctions result for the UBO.

    const res = await approve(profile.id, admin.id);

    expect(res.status).toBe(422);
    expect(res.body.error.details.blockers).toContainEqual(
      expect.objectContaining({
        subjectType: "ubo",
        subjectId: ubo.id,
        screeningType: "sanctions",
        reason: "missing_screening",
      }),
    );
  });

  it("refuses approval when an acting-on-behalf case is missing a beneficial owner's sanctions result", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const { profile } = await createBusinessKycWithCompany(investorProfile.id, { actingOnBehalf: true, status: "under_review" });
    const bo = await createBeneficialOwner(profile.id);

    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
    await createScreeningResult(profile.id, {
      subjectType: "beneficial_owner",
      subjectId: bo.id,
      screeningType: "pep",
      result: "clear",
    });
    // Deliberately no sanctions result for the beneficial owner.

    const res = await approve(profile.id, admin.id);

    expect(res.status).toBe(422);
    expect(res.body.error.details.blockers).toContainEqual(
      expect.objectContaining({
        subjectType: "beneficial_owner",
        subjectId: bo.id,
        screeningType: "sanctions",
        reason: "missing_screening",
      }),
    );
  });

  it("a beneficial owner's sanctions confirmed_match blocks approval exactly like any other subject", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const { profile } = await createBusinessKycWithCompany(investorProfile.id, { actingOnBehalf: true, status: "under_review" });
    const bo = await createBeneficialOwner(profile.id);

    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
    await createScreeningResult(profile.id, {
      subjectType: "beneficial_owner",
      subjectId: bo.id,
      screeningType: "sanctions",
      result: "confirmed_match",
    });
    await createScreeningResult(profile.id, {
      subjectType: "beneficial_owner",
      subjectId: bo.id,
      screeningType: "pep",
      result: "clear",
    });

    const res = await approve(profile.id, admin.id);

    expect(res.status).toBe(422);
    expect(res.body.error.details.blockers).toContainEqual(
      expect.objectContaining({
        subjectType: "beneficial_owner",
        subjectId: bo.id,
        screeningType: "sanctions",
        reason: "sanctions_confirmed_match",
      }),
    );
  });

  it("still allows reject and request_more_info on a case with a block", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id, { status: "under_review" });

    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "confirmed_match" });

    const rejectRes = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "reject", notes: "Not approved" });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.status).toBe("rejected");

    // Reset back to a decidable state for the second decision in this same test.
    await prisma.kycProfile.update({ where: { id: profile.id }, data: { status: "under_review" } });

    const moreInfoRes = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "request_more_info", notes: "Need more docs" });
    expect(moreInfoRes.status).toBe(200);
    expect(moreInfoRes.body.status).toBe("more_info_requested");
  });

  it("leaves an already-approved case's status untouched by this change", async () => {
    const { kycProfile } = await createApprovedInvestor();
    const fresh = await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycProfile.id } });
    expect(fresh.status).toBe("approved");
  });
});
