import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { suggestRiskLevel } from "../../src/kyc/risk";
import * as adminService from "../../src/kyc/adminService";
import { ForbiddenError } from "../../src/errors/AppError";
import { createAdmin, createUser } from "../factories/users";
import { createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

const basicInfoBody = {
  fullLegalName: "Jane Doe",
  dateOfBirth: "1990-01-01",
  nationality: "US",
  countryOfResidence: "US",
  countryOfCitizenship: "US",
  expectedInvestmentAmount: "50000",
  isPep: false,
};

// Section 4's pure derivation — unit-tested directly so every bucket is pinned down
// independent of the recompute wiring (tested separately below).
describe("suggestRiskLevel", () => {
  it("Low when everything is clear", () => {
    expect(suggestRiskLevel({ isPep: false, expectedInvestmentAmount: "50000", effectiveResults: ["clear"] })).toBe(
      "low",
    );
  });

  it("Medium when any effective result is a pending review (potential_match)", () => {
    expect(
      suggestRiskLevel({ isPep: false, expectedInvestmentAmount: "50000", effectiveResults: ["potential_match"] }),
    ).toBe("medium");
  });

  it("Medium at exactly the $1,000,000 investment threshold", () => {
    expect(suggestRiskLevel({ isPep: false, expectedInvestmentAmount: "1000000", effectiveResults: ["clear"] })).toBe(
      "medium",
    );
    expect(suggestRiskLevel({ isPep: false, expectedInvestmentAmount: "999999", effectiveResults: ["clear"] })).toBe(
      "low",
    );
  });

  it("High when the investor self-declared as a PEP", () => {
    expect(suggestRiskLevel({ isPep: true, expectedInvestmentAmount: null, effectiveResults: [] })).toBe("high");
  });

  it("High when any effective result is confirmed_match (e.g. a PEP confirmed_match)", () => {
    expect(
      suggestRiskLevel({ isPep: false, expectedInvestmentAmount: null, effectiveResults: ["confirmed_match"] }),
    ).toBe("high");
  });
});

describe("Risk level is recomputed on the fields it depends on", () => {
  it("recomputes to Medium after B2 saves expectedInvestmentAmount >= $1,000,000", async () => {
    const { user, investorProfile } = await createUser();
    await request(app).get("/kyc/me").set(authHeaderFor(user.id, { roles: ["investor"] }));

    const res = await request(app)
      .patch("/kyc/me/basic-info")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ ...basicInfoBody, expectedInvestmentAmount: "1000000" });
    expect(res.status).toBe(200);

    // Never exposed to the investor (see kyc/investor-safe-fields.test.ts) — read directly.
    const profile = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } });
    expect(profile.suggestedRiskLevel).toBe("medium");
    expect(profile.riskLevel).toBe("medium");
    expect(profile.riskLevelOverridden).toBe(false);
  });

  it("recomputes to High after B2 saves isPep=true", async () => {
    const { user, investorProfile } = await createUser();
    await request(app).get("/kyc/me").set(authHeaderFor(user.id, { roles: ["investor"] }));

    const res = await request(app)
      .patch("/kyc/me/basic-info")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ ...basicInfoBody, isPep: true, pepDetails: "Former minister" });
    expect(res.status).toBe(200);

    const profile = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } });
    expect(profile.suggestedRiskLevel).toBe("high");
    expect(profile.riskLevel).toBe("high");
  });
});

describe("Admin risk-level override", () => {
  async function seedCaseWithSuggestedMedium() {
    const { user, investorProfile } = await createUser();
    await request(app).get("/kyc/me").set(authHeaderFor(user.id, { roles: ["investor"] }));
    await request(app)
      .patch("/kyc/me/basic-info")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ ...basicInfoBody, expectedInvestmentAmount: "1000000" });
    const profile = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } });
    expect(profile.suggestedRiskLevel).toBe("medium");
    return profile;
  }

  it("rejects lowering below the suggested level without a reason", async () => {
    const profile = await seedCaseWithSuggestedMedium();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });

    const res = await request(app)
      .patch(`/admin/compliance/${profile.id}/risk-level`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ level: "low" });

    expect(res.status).toBe(400);
  });

  it("allows lowering below the suggested level with a reason, and records it in history", async () => {
    const profile = await seedCaseWithSuggestedMedium();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });

    const res = await request(app)
      .patch(`/admin/compliance/${profile.id}/risk-level`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ level: "low", reason: "Manually reviewed source of funds, no concern" });

    expect(res.status).toBe(200);
    expect(res.body.kycProfile.riskLevel).toBe("low");
    expect(res.body.override).toMatchObject({
      suggestedLevel: "medium",
      previousLevel: "medium",
      newLevel: "low",
      reason: "Manually reviewed source of funds, no concern",
      overriddenBy: { id: admin.id, email: admin.email, name: null },
    });

    const history = await prisma.riskLevelOverride.findMany({ where: { kycProfileId: profile.id } });
    expect(history).toHaveLength(1);
    expect(history[0].reason).toBe("Manually reviewed source of funds, no concern");

    const updated = await prisma.kycProfile.findUniqueOrThrow({ where: { id: profile.id } });
    expect(updated.riskLevel).toBe("low");
    expect(updated.riskLevelOverridden).toBe(true);
    expect(updated.suggestedRiskLevel).toBe("medium"); // the suggestion itself is untouched
  });

  it("allows raising the level with no reason", async () => {
    const profile = await seedCaseWithSuggestedMedium();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });

    const res = await request(app)
      .patch(`/admin/compliance/${profile.id}/risk-level`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ level: "high" });

    expect(res.status).toBe(200);
    expect(res.body.kycProfile.riskLevel).toBe("high");
  });

  it("recomputing after a screening result keeps working alongside an override", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id);

    // Override to High before anything else is recorded.
    await request(app)
      .patch(`/admin/compliance/${profile.id}/risk-level`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ level: "high" });

    // A later screening result recomputes the SUGGESTION, but must not silently discard the
    // override — riskLevel stays "high" (the override), suggestedRiskLevel reflects the
    // fresh computation.
    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
    const res = await request(app)
      .post(`/admin/compliance/${profile.id}/screening`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ subjectType: "applicant", screeningType: "pep", result: "clear" });

    expect(res.status).toBe(201);
    expect(res.body.riskLevel).toBe("high");
    expect(res.body.suggestedRiskLevel).toBe("low");
  });

  it("is restricted to the compliance roles (compliance_admin, admin, super_admin) over HTTP", async () => {
    const { investorProfile } = await createUser();
    const { user: plainAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id);

    const res = await request(app)
      .patch(`/admin/compliance/${profile.id}/risk-level`)
      .set(authHeaderFor(plainAdmin.id, { roles: ["finance_admin"] }))
      .send({ level: "high" });

    expect(res.status).toBe(403);
  });

  it("enforces the compliance-role check in the service itself, not just the route middleware", async () => {
    const { investorProfile } = await createUser();
    const profile = await ensureKycProfile(investorProfile.id);

    await expect(
      adminService.overrideRiskLevel(profile.id, "some-actor-id", ["finance_admin"], { level: "high" }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const fresh = await prisma.kycProfile.findUniqueOrThrow({ where: { id: profile.id } });
    expect(fresh.riskLevelOverridden).toBe(false);
  });
});
