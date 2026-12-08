import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { createAdmin, createUser } from "../factories/users";
import { createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

// Section 6 follow-up — screeningCount lets admin-web tell "never screened" apart from
// "screened and everything is clear", since riskLevel/hasPendingReview/hasBlock all read the
// same (null-or-default/false/false) for both cases.
describe("Compliance queue — screeningCount", () => {
  it("distinguishes no screening, all-clear, pending review, and blocked cases", async () => {
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });

    const { investorProfile: neverScreened } = await createUser();
    const neverScreenedProfile = await ensureKycProfile(neverScreened.id, { status: "submitted" });

    const { investorProfile: allClear } = await createUser();
    const allClearProfile = await ensureKycProfile(allClear.id, { status: "submitted" });
    await createScreeningResult(allClearProfile.id, { screeningType: "sanctions", result: "clear" });
    await createScreeningResult(allClearProfile.id, { screeningType: "pep", result: "clear" });

    const { investorProfile: pending } = await createUser();
    const pendingProfile = await ensureKycProfile(pending.id, { status: "submitted" });
    await createScreeningResult(pendingProfile.id, { screeningType: "sanctions", result: "potential_match" });

    const { investorProfile: blocked } = await createUser();
    const blockedProfile = await ensureKycProfile(blocked.id, { status: "submitted" });
    await createScreeningResult(blockedProfile.id, { screeningType: "sanctions", result: "confirmed_match" });

    const res = await request(app)
      .get("/admin/compliance/queue")
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }));

    expect(res.status).toBe(200);
    const byId = new Map(res.body.items.map((i: { kycId: string }) => [i.kycId, i]));

    expect(byId.get(neverScreenedProfile.id)).toMatchObject({
      screeningCount: 0,
      hasPendingReview: false,
      hasBlock: false,
    });

    expect(byId.get(allClearProfile.id)).toMatchObject({
      screeningCount: 2,
      hasPendingReview: false,
      hasBlock: false,
    });

    expect(byId.get(pendingProfile.id)).toMatchObject({
      screeningCount: 1,
      hasPendingReview: true,
      hasBlock: false,
    });

    expect(byId.get(blockedProfile.id)).toMatchObject({
      screeningCount: 1,
      hasPendingReview: false,
      hasBlock: true,
    });
  });
});
