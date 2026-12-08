import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { backfillRoiRanges } from "../../src/returns/backfill";
import { createAdminWith } from "../factories/refunds";
import { Q1, Q2, createActiveFor, createReturnsPackage, publishAndAccrue, twoAdmins } from "../factories/returns";
import { createPublishedPackageWithAllocations, TEST_ROI_TIERS } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { createApprovedInvestor, createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";

// The admin read endpoints (an investment's returns history, the balances check), the super admin's one write
// (supplying a missing ROI range) and the backfill that gives signed investments their range.

describe("GET /admin/investments/:id/returns", () => {
  it("shows the frozen range, the running buffer and advance, and every period's figures newest first", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "5");
    await publishAndAccrue(maker, checker, pkg.id, Q2, "30");
    const res = await request(app).get(`/admin/investments/${a.investment.id}/returns`).set(maker.headers);
    expect(res.status).toBe(200);
    expect(res.body.investment).toMatchObject({ id: a.investment.id, internalRef: a.investment.internalRef, status: "active", principal: "100000.00", roiMinAnnual: "14.00", roiMaxAnnual: "17.00", packageName: pkg.name });
    expect(res.body.balances).toEqual({ buffer: "0.00", advance: "1591.77" });
    expect(res.body.distributions.map((d: { periodEnd: string }) => d.periodEnd)).toEqual(["2026-06-30", "2026-03-31"]);
    expect(res.body.distributions[0]).toMatchObject({ outcome: "above_cap", daysActive: 91, creditedAmount: "4238.36", advanceRepaid: "997.26", advanceBefore: "2589.03", advanceAfter: "1591.77", status: "accrued", rateAnnual: "30.0000", investorSharePct: "70.00" });
    expect(res.body.distributions[1]).toMatchObject({ outcome: "below_floor", floorTopupAmount: "2589.03", lossCoveredAmount: "0.00", advanceFloorPart: "2589.03", advanceLossPart: "0.00" });
  });

  it("is for finance_admin, admin and super_admin only, and an unknown investment is a 404", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const url = `/admin/investments/${a.investment.id}/returns`;
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) expect((await request(app).get(url).set((await createAdminWith(roles)).headers)).status, roles.join()).toBe(200);
    for (const roles of [["compliance_admin"], ["investor"]]) {
      const { user } = await createUser();
      expect((await request(app).get(url).set(authHeaderFor(user.id, { roles }))).status, roles.join()).toBe(403);
    }
    // the investor whose investment it is cannot read it either
    expect((await request(app).get(url).set(authHeaderFor(a.user.id, { roles: ["investor"] }))).status).toBe(403);
    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).get("/admin/investments/6f1f2f8e-0000-4000-8000-000000000000/returns").set((await createAdminWith(["admin"])).headers)).status).toBe(404);
  });

  it("an investment that has earned nothing yet has an empty history and zero balances", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const res = await request(app).get(`/admin/investments/${a.investment.id}/returns`).set((await createAdminWith(["admin"])).headers);
    expect(res.body).toMatchObject({ balances: { buffer: "0.00", advance: "0.00" }, distributions: [] });
  });
});

describe("GET /admin/returns/balances-check", () => {
  it("says everything agrees, and lists the investors whose ledger drifted from their investments", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "5");
    const ok = await request(app).get("/admin/returns/balances-check").set(maker.headers);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ investorsChecked: 1, consistent: true, mismatches: [] });
    await prisma.$executeRaw`UPDATE ledger_accounts SET balance = balance - 0.01 WHERE owner_id = ${a.investorProfile.id}::uuid AND account_type = 'payout_advance'`;
    const bad = await request(app).get("/admin/returns/balances-check").set(maker.headers);
    expect(bad.body.consistent).toBe(false);
    expect(bad.body.mismatches).toEqual([{ investorId: a.investorProfile.id, buffer: { perInvestment: "0.00", ledger: "0.00" }, advance: { perInvestment: "2589.03", ledger: "2589.02" } }]);
  });
});

describe("supplying a missing ROI range (super admin only)", () => {
  const body = { roiMin: "12", roiMax: "15.5", reason: "Agreed with the investor at signing; the agreement printed this range by hand" };
  const post = (admin: { headers: Record<string, string> }, id: string, b: Record<string, unknown> = body) => request(app).post(`/admin/investments/${id}/roi-range`).set(admin.headers).send(b);

  async function withoutRange() {
    const { pkg } = await createReturnsPackage();
    return createActiveFor(pkg.id, { start: "2025-06-01", roi: null });
  }

  it("sets it once, with the reason in the audit trail", async () => {
    const a = await withoutRange();
    const sup = await createAdminWith(["super_admin"]);
    const res = await post(sup, a.investment.id);
    expect(res.status).toBe(200);
    expect(res.body.investment).toMatchObject({ id: a.investment.id, roiMinAnnual: "12.00", roiMaxAnnual: "15.50" });
    expect(await prisma.investment.findUniqueOrThrow({ where: { id: a.investment.id } })).toMatchObject({ roiMinAnnual: expect.anything() });
    const audit = JSON.parse((await prisma.auditLog.findFirstOrThrow({ where: { action: "investment_roi_range_supplied", entityId: a.investment.id } })).details as string);
    expect(audit).toMatchObject({ reason: body.reason, roiMinAnnual: "12.00", roiMaxAnnual: "15.50", investmentStatus: "active" });
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: "investment_roi_range_supplied" } })).actor).toBe(sup.user.id);
  });

  it("only the super admin: every other role is refused, and nothing is set", async () => {
    const a = await withoutRange();
    for (const roles of [["admin"], ["finance_admin"], ["compliance_admin"]]) expect((await post(await createAdminWith(roles), a.investment.id)).status, roles.join()).toBe(403);
    const { user } = await createUser();
    expect((await request(app).post(`/admin/investments/${a.investment.id}/roi-range`).set(authHeaderFor(user.id, { roles: ["investor"] })).send(body)).status).toBe(403);
    expect((await request(app).post(`/admin/investments/${a.investment.id}/roi-range`).send(body)).status).toBe(401);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: a.investment.id } })).roiMinAnnual).toBeNull();
  });

  it("needs a reason, an ordered range, an existing investment, one that is signed, and one without a range", async () => {
    const a = await withoutRange();
    const sup = await createAdminWith(["super_admin"]);
    expect((await post(sup, a.investment.id, { roiMin: "12", roiMax: "15" })).status).toBe(422);
    expect((await post(sup, a.investment.id, { ...body, reason: "no" })).status).toBe(422);
    expect((await post(sup, a.investment.id, { ...body, roiMin: "16", roiMax: "15" })).status).toBe(422);
    expect((await post(sup, a.investment.id, { ...body, extra: 1 })).status).toBe(422);
    expect((await post(sup, "6f1f2f8e-0000-4000-8000-000000000000")).status).toBe(404);
    const { pkg } = await createReturnsPackage();
    const { investorProfile } = await createApprovedInvestor();
    const draft = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id });
    const unsigned = await post(sup, draft.id);
    expect(unsigned.status).toBe(409);
    expect(unsigned.body.error.message).toMatch(/has not been signed yet/);

    expect((await post(sup, a.investment.id)).status).toBe(200);
    const again = await post(sup, a.investment.id, { ...body, roiMin: "1", roiMax: "2" });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/never changed once set/);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: a.investment.id } })).roiMinAnnual?.toFixed(2)).toBe("12.00");
    await expect(prisma.$executeRaw`UPDATE investments SET roi_min_annual = 1 WHERE id = ${a.investment.id}::uuid`).rejects.toThrow(/frozen once set/);
  });

  it("publishing is refused for a period until it has been supplied, then goes through", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01", roi: null });
    const { maker } = await twoAdmins();
    const { periodApi, periodBody } = await import("../factories/returns");
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    expect((await periodApi.raise(maker, id)).status).toBe(409);
    await post(await createAdminWith(["super_admin"]), a.investment.id).expect(200);
    expect((await periodApi.raise(maker, id)).status).toBe(201);
  });
});

describe("the backfill of frozen ranges", () => {
  it("fills a fixed package's investments from its range and a dynamic package's from the tier for the tenure chosen; never guesses, never overwrites, and can be re-run", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const fixed = await createPublishedPackageWithAllocations();
    const dynamic = await createPublishedPackageWithAllocations({ isDynamic: true });
    const noRange = await createPublishedPackageWithAllocations();
    const mk = (packageId: string, extra: Record<string, unknown> = {}) => createTestInvestment({ investorId: investorProfile.id, packageId, status: "pending_funding", ...extra });
    const onFixed = await mk(fixed.package.id);
    const onTier3 = await mk(dynamic.package.id, { chosenTenureYears: 3 });
    const onTier5 = await mk(dynamic.package.id, { chosenTenureYears: 5 });
    const noTenure = await mk(dynamic.package.id);
    const onNoRange = await mk(noRange.package.id);
    const frozenAlready = await mk(fixed.package.id);
    // clear them all to the state of an older database, except one already frozen
    await prisma.$executeRaw`ALTER TABLE investments DISABLE TRIGGER investments_roi_frozen`;
    await prisma.$executeRaw`UPDATE investments SET roi_min_annual = NULL, roi_max_annual = NULL WHERE id <> ${frozenAlready.id}::uuid`;
    await prisma.$executeRaw`ALTER TABLE investments ENABLE TRIGGER investments_roi_frozen`;
    await prisma.package.update({ where: { id: noRange.package.id }, data: { roiMin: null, roiMax: null } });
    await prisma.$executeRaw`ALTER TABLE investments DISABLE TRIGGER investments_roi_frozen`;
    await prisma.$executeRaw`UPDATE investments SET roi_min_annual = 1, roi_max_annual = 2 WHERE id = ${frozenAlready.id}::uuid`; // frozen at an older range
    await prisma.$executeRaw`ALTER TABLE investments ENABLE TRIGGER investments_roi_frozen`;
    await prisma.package.update({ where: { id: fixed.package.id }, data: { roiMin: "15", roiMax: "19" } });

    const report = await backfillRoiRanges();
    expect(report.filled).toBe(3);
    expect(report.unresolved.map((u) => [u.internalRef, u.reason]).sort()).toEqual(
      [[noTenure.internalRef, "no tenure was chosen"], [onNoRange.internalRef, "the package has no ROI range"]].sort(),
    );
    const range = async (id: string) => {
      const r = await prisma.investment.findUniqueOrThrow({ where: { id } });
      return r.roiMinAnnual ? [r.roiMinAnnual.toFixed(2), r.roiMaxAnnual!.toFixed(2)] : null;
    };
    expect(await range(onFixed.id)).toEqual(["15.00", "19.00"]);
    expect(await range(onTier3.id)).toEqual(["20.00", "22.00"]);
    expect(await range(onTier5.id)).toEqual(["22.00", "26.00"]);
    expect(await range(noTenure.id)).toBeNull();
    expect(await range(onNoRange.id)).toBeNull();
    expect(await range(frozenAlready.id)).toEqual(["1.00", "2.00"]); // never overwritten

    // re-run: nothing more to fill; once a tier is missing for a chosen tenure it says so
    expect((await backfillRoiRanges()).filled).toBe(0);
    await prisma.package.update({ where: { id: noRange.package.id }, data: { roiMin: "5", roiMax: "6" } });
    const third = await backfillRoiRanges();
    expect(third.filled).toBe(1);
    expect(third.unresolved.map((u) => u.internalRef)).toEqual([noTenure.internalRef]);
    void TEST_ROI_TIERS;
  });
});
