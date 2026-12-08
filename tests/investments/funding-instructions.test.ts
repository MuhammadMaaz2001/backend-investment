import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { PayoutFrequency } from "../../src/generated/prisma/client";
import * as packagesService from "../../src/packages/service";
import { createApprovedInvestor } from "../factories/users";
import { TEST_BANK_DETAILS, createCategory, createDraftPackage, saveTestBankDetails } from "../factories/catalog";
import type { PackageBankDetailsInput } from "../../src/packages/schema";
import { authHeaderFor } from "../helpers/auth";

async function publishWithPayoutOptions(cadences: PayoutFrequency[], bankDetails: PackageBankDetailsInput = TEST_BANK_DETAILS) {
  const categories = await Promise.all(cadences.map((payoutCadence) => createCategory({ payoutCadence })));
  const pkg = await createDraftPackage({ isDynamic: false, minInvestment: "50000.00" });
  const weight = (1 / categories.length).toFixed(4);
  await packagesService.setAllocations(pkg.id, { allocations: categories.map((c) => ({ categoryId: c.id, weight })) });
  await packagesService.upsertContent(pkg.id, { sections: [{ blockType: "richtext", content: "<p>About</p>" }] });
  await saveTestBankDetails(pkg.id, bankDetails);
  await packagesService.updatePackage(pkg.id, { disclaimerText: "Accept the risks.", status: "published" });
  return packagesService.getPackage(pkg.id);
}

async function commitFixture(headers: Record<string, string>, packageId: string) {
  const res = await request(app)
    .post("/investments")
    .set(headers)
    .send({
      packageId,
      principal: "50000.00",
      payoutFrequency: "yearly",
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
    });
  return res.body.investment as { id: string; internalRef: string };
}

describe("Funding instructions (6.5)", () => {
  it("a draft investment has no instructions (409)", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const investment = await commitFixture(headers, pkg.package.id);

    const res = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(headers);
    expect(res.status).toBe(409);

    const dbRow = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(dbRow.status).toBe("draft");
  });

  it("moves docs_signed -> pending_funding on first read, and the reference matches the investment's own internalRef", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const investment = await commitFixture(headers, pkg.package.id);

    await prisma.investment.update({ where: { id: investment.id }, data: { status: "docs_signed" } });

    const res = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(headers);
    expect(res.status).toBe(200);
    expect(res.body.reference).toBe(investment.internalRef);
    expect(res.body.bankDetails).toHaveProperty("bankName");
    expect(res.body.bankDetails).toHaveProperty("accountNumber");
    expect(res.body.notes.length).toBeGreaterThanOrEqual(2);
    expect(res.body.notes.join(" ")).toContain(investment.internalRef);

    const dbRow = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(dbRow.status).toBe("pending_funding");
  });

  it("a second read after the transition is a no-op (stays pending_funding, same reference)", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const investment = await commitFixture(headers, pkg.package.id);
    await prisma.investment.update({ where: { id: investment.id }, data: { status: "docs_signed" } });

    const first = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(headers);
    expect(first.status).toBe(200);

    const second = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(headers);
    expect(second.status).toBe(200);
    expect(second.body.reference).toBe(investment.internalRef);

    const dbRow = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(dbRow.status).toBe("pending_funding");
  });

  it("still available (read-only, no further transition) once funds have already arrived or later", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const investment = await commitFixture(headers, pkg.package.id);
    await prisma.investment.update({ where: { id: investment.id }, data: { status: "funding_received" } });

    const res = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(headers);
    expect(res.status).toBe(200);
    expect(res.body.reference).toBe(investment.internalRef);

    const dbRow = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(dbRow.status).toBe("funding_received");
  });

  it("ownership scoped: investor A cannot read investor B's funding instructions (404)", async () => {
    const { user: userA } = await createApprovedInvestor();
    const { user: userB } = await createApprovedInvestor();
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const headersA = authHeaderFor(userA.id, { roles: ["investor"] });
    const headersB = authHeaderFor(userB.id, { roles: ["investor"] });
    const investmentA = await commitFixture(headersA, pkg.package.id);
    await prisma.investment.update({ where: { id: investmentA.id }, data: { status: "docs_signed" } });

    const res = await request(app).get(`/investments/${investmentA.id}/funding-instructions`).set(headersB);
    expect(res.status).toBe(404);

    // And investor B's own genuinely-nonexistent investment id also 404s the same way —
    // "doesn't exist" and "belongs to someone else" are indistinguishable, on purpose.
    const notFound = await request(app)
      .get(`/investments/00000000-0000-0000-0000-000000000000/funding-instructions`)
      .set(headersB);
    expect(notFound.status).toBe(404);
  });

  it("401s unauthenticated", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const investment = await commitFixture(headers, pkg.package.id);

    const res = await request(app).get(`/investments/${investment.id}/funding-instructions`);
    expect(res.status).toBe(401);
  });

  // Slice 3, 6.7 — a US Global Account has TWO routing numbers (ACH and Fedwire, confirmed live
  // against the Airwallex sandbox) and no IBAN. Both routing numbers must reach the investor as
  // separate, labelled fields.
  it("exposes the ACH and Fedwire routing numbers as separate fields, and null for an account with no IBAN", async () => {
    const { user } = await createApprovedInvestor();
    const usAccount: PackageBankDetailsInput = {
      bankName: "First Global Bank",
      accountName: "Alpha Holdings Ltd",
      accountNumber: "9876543210",
      bankAddress: "1 Wall Street",
      city: "New York",
      stateProvince: "NY",
      postalCode: "10005",
      country: "US",
      currency: "USD",
      achRoutingNumber: "026073150",
      fedwireRoutingNumber: "026073008",
    };
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly], usAccount);
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const investment = await commitFixture(headers, pkg.package.id);
    await prisma.investment.update({ where: { id: investment.id }, data: { status: "docs_signed" } });

    const res = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(headers);
    expect(res.status).toBe(200);
    expect(res.body.bankDetails.achRoutingNumber).toBe("026073150");
    expect(res.body.bankDetails.fedwireRoutingNumber).toBe("026073008");
    expect(res.body.bankDetails.iban).toBeNull();
    expect(res.body.bankDetails.countryName).toBe("United States");
  });
});
