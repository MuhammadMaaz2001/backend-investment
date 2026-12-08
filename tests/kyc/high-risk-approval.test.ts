import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createUser } from "../factories/users";
import { createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";
import { recomputeSuggestedRiskLevel } from "../../src/kyc/risk";

async function seedHighRiskCase() {
  const { user, investorProfile } = await createUser();
  const profile = await ensureKycProfile(investorProfile.id, { isPep: true, status: "under_review" });
  // Satisfy the safety net (section 3) so only the section 5 justification rule is in play.
  await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
  await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
  // The factory writes above are raw inserts (no recompute side effect) — trigger it directly
  // so kyc_profiles.risk_level actually reflects isPep=true ("high") before the decision is
  // made, the same way the real B2/C3 code paths would have left it.
  await recomputeSuggestedRiskLevel(prisma, profile.id);
  return { user, investorProfile, profile };
}

// A High-risk case needs two people (kyc/approval.ts): a different compliance person confirms the first approval.
async function confirmBySecondPerson(approvalRequestId: string) {
  const { user: second } = await createAdmin({ roles: ["compliance_admin"] });
  const res = await request(app).post(`/admin/approvals/${approvalRequestId}/approve`).set(authHeaderFor(second.id, { roles: ["compliance_admin"] })).send({});
  expect(res.status).toBe(200);
  return second;
}

// Section 5 — a High-risk approve needs a written internal justification, separate from
// `notes`, which is investor-visible.
describe("High-risk approval requires an internal justification", () => {
  it("refuses to approve a High-risk case without highRiskJustification", async () => {
    const { profile } = await seedHighRiskCase();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });

    const res = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "approve", notes: "Looks fine" });

    expect(res.status).toBe(400);

    const fresh = await prisma.kycProfile.findUniqueOrThrow({ where: { id: profile.id } });
    expect(fresh.status).not.toBe("approved");
  });

  it("succeeds once highRiskJustification is provided, and stores it separately from notes", async () => {
    const { profile } = await seedHighRiskCase();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });

    const res = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({
        decision: "approve",
        notes: "Investor-visible: your application has been approved",
        highRiskJustification: "PEP declared, sanctions/PEP screening clear, source of funds independently verified",
      });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("awaiting_second_approval");
    expect(await prisma.kycReview.count({ where: { kycProfileId: profile.id } })).toBe(0);
    await confirmBySecondPerson(res.body.approvalRequestId);

    const review = await prisma.kycReview.findFirstOrThrow({ where: { kycProfileId: profile.id, decision: "approve" } });
    expect(review.notes).toBe("Investor-visible: your application has been approved");
    expect(review.highRiskJustification).toBe(
      "PEP declared, sanctions/PEP screening clear, source of funds independently verified",
    );
  });

  it("never exposes the justification, screening data, or risk data on any investor-facing response", async () => {
    const { user, profile } = await seedHighRiskCase();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });

    const first = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({
        decision: "approve",
        notes: "Approved",
        highRiskJustification: "Internal-only justification text — must never leak",
      });
    await confirmBySecondPerson(first.body.approvalRequestId);

    const res = await request(app).get("/kyc/me").set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);

    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain("highRiskJustification");
    expect(raw).not.toContain("Internal-only justification text");
    expect(raw).not.toContain("suggestedRiskLevel");
    expect(raw).not.toContain("riskLevelOverridden");
    expect(raw).not.toContain("riskLevel");
    expect(raw).not.toContain("screeningResults");
    expect(raw).not.toContain("riskLevelOverrides");

    // The investor DOES see the decision + its investor-visible notes.
    expect(res.body.reviews).toContainEqual(
      expect.objectContaining({ decision: "approve", notes: "Approved" }),
    );
    expect(Object.keys(res.body.reviews[0])).toEqual(["decision", "notes", "createdAt"]);
  });
});
