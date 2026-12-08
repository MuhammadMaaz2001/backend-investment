import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";

describe("Investor investment response carries the signed agreement's content", () => {
  it("returns the snapshot and accepted disclaimer text to the owner only", async () => {
    const { user: owner, investorProfile } = await createApprovedInvestor();
    const { user: other } = await createApprovedInvestor();
    const { package: pkg } = await createPublishedPackageWithAllocations();
    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.id,
      disclaimerAcceptedText: "<p>Accept the risks.</p>",
    });

    const own = await request(app).get(`/investments/${investment.id}`).set(authHeaderFor(owner.id, { roles: ["investor"] }));
    expect(own.status).toBe(200);
    expect(own.body.investment.disclaimerAcceptedText).toBe("<p>Accept the risks.</p>");
    expect(own.body.investment.agreementPartySnapshot).toHaveProperty("identityDocumentNumber");
    expect(own.body.investment.agreementPartySnapshot).toHaveProperty("nextOfKin");
    expect(own.body.investment.agreementPartySnapshot).toHaveProperty("bankDetails");

    const list = await request(app).get("/investments").set(authHeaderFor(owner.id, { roles: ["investor"] }));
    expect(list.body.investments[0].disclaimerAcceptedText).toBe("<p>Accept the risks.</p>");

    const theirs = await request(app).get(`/investments/${investment.id}`).set(authHeaderFor(other.id, { roles: ["investor"] }));
    expect(theirs.status).toBe(404);
    expect(JSON.stringify(theirs.body)).not.toContain("Accept the risks");
    const otherList = await request(app).get("/investments").set(authHeaderFor(other.id, { roles: ["investor"] }));
    expect(otherList.body.investments).toEqual([]);
  });
});
