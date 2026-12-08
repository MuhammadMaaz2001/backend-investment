import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createUser } from "../factories/users";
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

// Locks in advanceStep()'s forward-only rule (kyc/service.ts) — an investor editing an
// earlier step (e.g. from a review screen) must never regress the wizard.
describe("current_step never moves backward", () => {
  it("stays at a later step when an earlier step (basic-info) is edited again", async () => {
    const { user, investorProfile } = await createUser();

    // Create the kyc_profile (B1 lazily creates it) then fast-forward currentStep to "review"
    // the way a real investor who already finished every step would be.
    await request(app).get("/kyc/me").set(authHeaderFor(user.id, { roles: ["investor"] }));
    const profile = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } });
    await prisma.kycProfile.update({ where: { id: profile.id }, data: { currentStep: "review" } });

    const res = await request(app)
      .patch("/kyc/me/basic-info")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(basicInfoBody);

    expect(res.status).toBe(200);
    expect(res.body.kycProfile.currentStep).toBe("review");
  });

  it("still advances forward normally on a fresh case (this isn't just permanently stuck)", async () => {
    const { user } = await createUser();
    await request(app).get("/kyc/me").set(authHeaderFor(user.id, { roles: ["investor"] }));

    const res = await request(app)
      .patch("/kyc/me/basic-info")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(basicInfoBody);

    expect(res.status).toBe(200);
    expect(res.body.kycProfile.currentStep).toBe("investor_type");
  });
});
