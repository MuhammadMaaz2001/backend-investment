import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { PayoutFrequency } from "../../src/generated/prisma/client";
import * as packagesService from "../../src/packages/service";
import { createApprovedInvestor } from "../factories/users";
import { createCategory, createDraftPackage, saveTestBankDetails } from "../factories/catalog";
import { authHeaderFor } from "../helpers/auth";

async function publishWithPayoutOptions(cadences: PayoutFrequency[], overrides: { isDynamic?: boolean } = {}) {
  const categories = await Promise.all(cadences.map((payoutCadence) => createCategory({ payoutCadence })));
  const pkg = await createDraftPackage({ isDynamic: overrides.isDynamic ?? false, minInvestment: "50000.00" });
  const weight = (1 / categories.length).toFixed(4);
  await packagesService.setAllocations(pkg.id, { allocations: categories.map((c) => ({ categoryId: c.id, weight })) });
  await packagesService.upsertContent(pkg.id, { sections: [{ blockType: "richtext", content: "<p>About</p>" }] });
  await saveTestBankDetails(pkg.id);
  await packagesService.updatePackage(pkg.id, { disclaimerText: "Accept the risks.", status: "published" });
  return packagesService.getPackage(pkg.id);
}

async function commitFixture(headers: Record<string, string>, packageId: string, overrides: Record<string, unknown> = {}) {
  return request(app)
    .post("/investments")
    .set(headers)
    .send({
      packageId,
      principal: "50000.00",
      payoutFrequency: "yearly",
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
      ...overrides,
    });
}

describe("Investment reads and draft edits (6.3)", () => {
  it("lists and reads only the caller's own investments, with the package summary attached", async () => {
    const { user: userA } = await createApprovedInvestor();
    const { user: userB } = await createApprovedInvestor();
    const pkgA1 = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const pkgA2 = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const pkgB = await publishWithPayoutOptions([PayoutFrequency.yearly]);

    const headersA = authHeaderFor(userA.id, { roles: ["investor"] });
    const headersB = authHeaderFor(userB.id, { roles: ["investor"] });

    const a1 = await commitFixture(headersA, pkgA1.package.id);
    const a2 = await commitFixture(headersA, pkgA2.package.id);
    await commitFixture(headersB, pkgB.package.id);

    const listA = await request(app).get("/investments").set(headersA);
    expect(listA.status).toBe(200);
    expect(listA.body.investments.map((i: any) => i.id).sort()).toEqual(
      [a1.body.investment.id, a2.body.investment.id].sort(),
    );
    expect(listA.body.investments[0].package).toHaveProperty("name");

    const detail = await request(app).get(`/investments/${a1.body.investment.id}`).set(headersA);
    expect(detail.status).toBe(200);
    expect(detail.body.investment.id).toBe(a1.body.investment.id);
  });

  it("ownership — investor A cannot read, update, or otherwise see investor B's investment", async () => {
    const { user: userA } = await createApprovedInvestor();
    const { user: userB } = await createApprovedInvestor();
    const pkgB = await publishWithPayoutOptions([PayoutFrequency.yearly]);

    const headersA = authHeaderFor(userA.id, { roles: ["investor"] });
    const headersB = authHeaderFor(userB.id, { roles: ["investor"] });

    const commitB = await commitFixture(headersB, pkgB.package.id);
    expect(commitB.status).toBe(201);
    const investmentId = commitB.body.investment.id;

    const getAsA = await request(app).get(`/investments/${investmentId}`).set(headersA);
    expect(getAsA.status).toBe(404);

    const patchAsA = await request(app)
      .patch(`/investments/${investmentId}`)
      .set(headersA)
      .send({ principal: "60000.00" });
    expect(patchAsA.status).toBe(404);

    const listAsA = await request(app).get("/investments").set(headersA);
    expect(listAsA.body.investments).toHaveLength(0);
  });

  it("PATCH edits principal/payoutFrequency/chosenTenureYears while draft, re-validated against the package", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkg = await publishWithPayoutOptions([PayoutFrequency.quarterly, PayoutFrequency.yearly]);

    const commit = await commitFixture(headers, pkg.package.id, { payoutFrequency: "yearly" });
    expect(commit.status).toBe(201);
    const id = commit.body.investment.id;

    const updated = await request(app)
      .patch(`/investments/${id}`)
      .set(headers)
      .send({ principal: "75000.00", payoutFrequency: "quarterly" });
    expect(updated.status).toBe(200);
    // Prisma's Decimal.toJSON() normalizes trailing zeros ("75000.00" -> "75000") — comparing
    // numeric value, not the exact input string.
    expect(Number(updated.body.investment.principal)).toBe(75000);
    expect(updated.body.investment.payoutFrequency).toBe("quarterly");

    // Re-validated: below minimum still rejected on PATCH.
    const belowMin = await request(app).patch(`/investments/${id}`).set(headers).send({ principal: "1.00" });
    expect(belowMin.status).toBe(422);

    // Re-validated: a payout option this package doesn't offer is still rejected on PATCH.
    const badPayout = await request(app)
      .patch(`/investments/${id}`)
      .set(headers)
      .send({ payoutFrequency: "half_yearly" });
    expect(badPayout.status).toBe(422);

    // Unrelated fields survive an untouched PATCH.
    const reFetched = await request(app).get(`/investments/${id}`).set(headers);
    expect(Number(reFetched.body.investment.principal)).toBe(75000);
  });

  it("PATCH re-validates chosenTenureYears against the package's isDynamic on the merged state", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const dynamicPkg = await publishWithPayoutOptions([PayoutFrequency.yearly], { isDynamic: true });

    const commit = await commitFixture(headers, dynamicPkg.package.id, { chosenTenureYears: 2 });
    expect(commit.status).toBe(201);
    const id = commit.body.investment.id;

    const updated = await request(app).patch(`/investments/${id}`).set(headers).send({ chosenTenureYears: 4 });
    expect(updated.status).toBe(200);
    expect(updated.body.investment.chosenTenureYears).toBe(4);
  });

  it("blocks PATCH once an investment has moved past draft", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly]);

    const commit = await commitFixture(headers, pkg.package.id);
    const id = commit.body.investment.id;
    await prisma.investment.update({ where: { id }, data: { status: "docs_signed" } });

    const res = await request(app).patch(`/investments/${id}`).set(headers).send({ principal: "60000.00" });
    expect(res.status).toBe(409);
  });

  it("rejects a PATCH body with no fields at all", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkg = await publishWithPayoutOptions([PayoutFrequency.yearly]);
    const commit = await commitFixture(headers, pkg.package.id);

    const res = await request(app).patch(`/investments/${commit.body.investment.id}`).set(headers).send({});
    expect(res.status).toBe(422);
  });
});
