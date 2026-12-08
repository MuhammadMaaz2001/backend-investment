import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { candidateYears, windowOf, yearLabel } from "../../src/packages/performance/calc";
import { PERFORMANCE_NOTE } from "../../src/packages/performance/wording";
import { authHeaderFor } from "../helpers/auth";
import { FORBIDDEN_KEYS } from "../helpers/returnsVisibility";
import { createActiveFor, createReturnsPackage, periodApi, publishAndAccrue, twoAdmins } from "../factories/returns";
import { approveRequest, createAdminWith, rejectRequest, type TestAdmin } from "../factories/refunds";
import { createAgent } from "../factories/agents";

// Historical performance on package pages (packages/performance/): per package and ended calendar year, the average annual return credited to its
// investors (capital-days weighted, one decimal), raised by an admin and published by a second person, retracted when a period in the year is
// reversed, shown only to investors (never agents), and never with anything else of the returns engine.

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
// The 2025 quarters (an ended year): 90 + 91 + 92 + 92 = 365 days.
const Q = [
  { periodStart: "2025-01-01", periodEnd: "2025-03-31" },
  { periodStart: "2025-04-01", periodEnd: "2025-06-30" },
  { periodStart: "2025-07-01", periodEnd: "2025-09-30" },
  { periodStart: "2025-10-01", periodEnd: "2025-12-31" },
];
// Gross annual rates per quarter; at the default 70% share the investors' rates are 14, 15.4, 16.8 and 14 (all inside the 14-17 range), so a
// whole year averages (14x90 + 15.4x91 + 16.8x92 + 14x92) / 365 = 15.05...: "15.1".
const RATES = ["20", "22", "24", "20"];

const perf = {
  admin: (admin: TestAdmin, packageId: string) => request(app).get(`/admin/packages/${packageId}/performance`).set(admin.headers),
  raise: (admin: TestAdmin, packageId: string, year: number) => request(app).post(`/admin/packages/${packageId}/performance/${year}`).set(admin.headers).send({}),
  investor: (userId: string, packageId: string) => request(app).get(`/packages/${packageId}/performance`).set(authHeaderFor(userId)),
};

/** A package with `investors` investors from `start`, and the 2025 periods given published and applied. */
async function packageWithYear(options: { investors?: number; start?: string; quarters?: number; fromQuarter?: number } = {}) {
  const { pkg } = await createReturnsPackage();
  const holders = [];
  for (let i = 0; i < (options.investors ?? 5); i += 1) holders.push(await createActiveFor(pkg.id, { start: options.start ?? "2025-01-01", fullName: `Investor ${i + 1}` }));
  const people = await twoAdmins();
  const periods = [];
  for (let i = options.fromQuarter ?? 0; i < (options.quarters ?? 4); i += 1) periods.push(await publishAndAccrue(people.maker, people.checker, pkg.id, Q[i], RATES[i]));
  return { pkg, holders, people, periods };
}

const year2025 = (body: { years: { year: number }[] }) => body.years.find((y) => y.year === 2025)!;

describe("the year windows (pure)", () => {
  it("a calendar year, a partial first year from the first earning day, and only years that have ended", () => {
    expect(windowOf(2025, d("2024-06-01"))).toEqual({ year: 2025, from: d("2025-01-01"), to: d("2025-12-31"), partial: false });
    expect(windowOf(2025, d("2025-09-01"))).toEqual({ year: 2025, from: d("2025-09-01"), to: d("2025-12-31"), partial: true });
    expect(yearLabel(windowOf(2025, d("2025-09-01")))).toBe("From 1 September 2025");
    expect(yearLabel(windowOf(2025, d("2025-01-01")))).toBe("2025");
    expect(candidateYears(d("2023-05-01"), d("2026-10-21"))).toEqual([2025, 2024, 2023]);
    expect(candidateYears(d("2026-02-01"), d("2026-10-21"))).toEqual([]);
    expect(candidateYears(null, d("2026-10-21"))).toEqual([]);
  });
});

describe("raising, approving and what an investor sees", () => {
  it("one admin raises, another approves; the investor then sees the year's figure with the note, an agent never does", async () => {
    const { pkg, holders } = await packageWithYear();
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);

    const view = await perf.admin(maker, pkg.id);
    expect(view.status).toBe(200);
    expect(view.body.minInvestors).toBe(5);
    expect(year2025(view.body)).toMatchObject({ from: "2025-01-01", to: "2025-12-31", partial: false, label: "2025", current: null, canRaise: true, blockers: [] });
    expect(year2025(view.body).preview).toMatchObject({ averageAnnualReturnPct: "15.1", investorCount: 5, rangeMinPct: "14.00", rangeMaxPct: "17.00" });
    // The figure is what the distributions say: credited over the year / (capital x days / 365).
    const rows = await prisma.distribution.findMany({ where: { profitPeriod: { packageId: pkg.id } } });
    const credited = rows.reduce((s, r) => s + Number(r.creditedAmount), 0);
    const capitalDays = rows.reduce((s, r) => s + Number(r.capitalBase) * r.daysActive, 0);
    expect(((credited * 365 * 100) / capitalDays).toFixed(1)).toBe("15.1");

    expect((await perf.investor(holders[0].user.id, pkg.id)).body).toEqual({ package: { id: pkg.id, name: pkg.name }, years: [], footnote: PERFORMANCE_NOTE });

    const raised = await perf.raise(maker, pkg.id, 2025);
    expect(raised.status).toBe(201);
    expect(raised.body.performanceYear).toMatchObject({ year: 2025, status: "pending_approval", averageAnnualReturnPct: "15.1", investorCount: 5, minInvestors: 5 });
    expect(raised.body.approvalRequest).toMatchObject({ status: "pending", directBySuperAdmin: false });
    expect((await perf.raise(checker, pkg.id, 2025)).status).toBe(409); // one live figure per year
    expect((await perf.investor(holders[0].user.id, pkg.id)).body.years).toEqual([]); // nothing before approval

    // The approver reads the figure and that working it out now still gives the same inputs.
    const detail = await request(app).get(`/admin/approvals/${raised.body.approvalRequest.id}`).set(checker.headers);
    expect(detail.body.description).toMatchObject({ year: 2025, label: "2025", averageAnnualReturnPct: "15.1", investorCount: 5, now: { averageAnnualReturnPct: "15.1", inputsUnchanged: true, blockers: [] } });
    expect(detail.body.approvalRequest.subject.packageName).toBe(pkg.name);

    expect((await approveRequest(maker, raised.body.approvalRequest.id)).status).toBe(403); // never the maker
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);

    const seen = await perf.investor(holders[0].user.id, pkg.id);
    expect(seen.status).toBe(200);
    expect(seen.body.years).toEqual([{ year: 2025, from: "2025-01-01", to: "2025-12-31", partial: false, label: "2025", averageAnnualReturnPct: "15.1" }]);
    expect(seen.body.footnote).toBe(PERFORMANCE_NOTE);
    // Any investor reads a published package's figures; an agent and an admin are refused (an agent can read GET /packages/:id).
    const stranger = await createActiveFor((await createReturnsPackage()).pkg.id, { start: "2025-01-01", fullName: "Someone Else" });
    expect((await perf.investor(stranger.user.id, pkg.id)).body.years).toHaveLength(1);
    const agent = await createAgent();
    expect((await request(app).get(`/packages/${pkg.id}/performance`).set(agent.headers)).status).toBe(403);
    expect((await request(app).get(`/packages/${pkg.id}`).set(agent.headers)).body).not.toHaveProperty("years");
    expect((await request(app).get(`/packages/${pkg.id}/performance`).set(checker.headers)).status).toBe(403);

    // Nothing of the returns engine: no forbidden key, and none of the engine's figures, in the investor's response.
    const text = JSON.stringify(seen.body);
    JSON.parse(text, (key, value) => {
      expect(FORBIDDEN_KEYS.test(key), key).toBe(false);
      return value;
    });
    for (const r of rows) for (const v of [r.grossAmount, r.creditedAmount, r.bricketxShare, r.floorAmount, r.capAmount, r.actualInvestorShare]) if (!v.isZero()) expect(text).not.toContain(v.toFixed(2));
    expect(text).not.toMatch(/investorCount|creditedTotal|capitalDays|rangeM/);

    const admin = await perf.admin(maker, pkg.id);
    expect(year2025(admin.body)).toMatchObject({ canRaise: false, blockers: [], preview: null, current: { status: "published", averageAnnualReturnPct: "15.1" } });
    const audits = await prisma.auditLog.findMany({ where: { entity: "package_performance", action: { startsWith: "package_performance_" } }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => a.action)).toEqual(["package_performance_raised", "package_performance_published"]);
  });

  it("an archived package's figures are for the people who hold it only; an unknown package is 404", async () => {
    const { pkg, holders } = await packageWithYear();
    const sa = await createAdminWith(["super_admin"]);
    const raised = await perf.raise(sa, pkg.id, 2025);
    expect(raised.status).toBe(201);
    expect(raised.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true }); // the super admin acts alone
    await prisma.package.update({ where: { id: pkg.id }, data: { status: "archived" } });
    expect((await perf.investor(holders[0].user.id, pkg.id)).body.years).toHaveLength(1);
    const stranger = await createActiveFor((await createReturnsPackage()).pkg.id, { start: "2025-01-01", fullName: "Someone Else" });
    expect((await perf.investor(stranger.user.id, pkg.id)).status).toBe(404);
    expect((await perf.investor(stranger.user.id, "6f1d1c9e-1d5b-4b8e-9a51-2a8f0a3f9c11")).status).toBe(404);
  });
});

describe("what stops a year", () => {
  it("too few investors (a setting only the super admin changes), days no period covers, and a year that has not ended", async () => {
    const { pkg, people } = await packageWithYear({ investors: 4, quarters: 3 });
    const admin = await createAdminWith(["admin"]);
    const codes = async () => year2025((await perf.admin(admin, pkg.id)).body).blockers.map((b: { code: string }) => b.code).sort();
    expect(await codes()).toEqual(["days_not_covered", "too_few_investors"]);
    const refused = await perf.raise(admin, pkg.id, 2025);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("PERFORMANCE_NOT_READY");
    expect(refused.body.error.details.blockers.map((b: { code: string }) => b.code).sort()).toEqual(["days_not_covered", "too_few_investors"]);
    expect(refused.body.error.details.blockers.find((b: { code: string }) => b.code === "days_not_covered").message).toContain("1 October 2025");

    expect((await request(app).put("/admin/package-performance/settings").set(admin.headers).send({ minInvestors: 4 })).status).toBe(403);
    const sa = await createAdminWith(["super_admin"]);
    const saved = await request(app).put("/admin/package-performance/settings").set(sa.headers).send({ minInvestors: 4 });
    expect(saved.status).toBe(200);
    expect(saved.body.settings).toMatchObject({ minInvestors: 4, defaultMinInvestors: 5 });
    expect((await request(app).put("/admin/package-performance/settings").set(sa.headers).send({ minInvestors: 0 })).status).toBe(422);
    expect((await request(app).get("/admin/package-performance/settings").set(admin.headers)).body.settings.minInvestors).toBe(4);
    expect(await codes()).toEqual(["days_not_covered"]);

    await publishAndAccrue(people.maker, people.checker, pkg.id, Q[3], RATES[3]);
    expect(await codes()).toEqual([]);
    expect((await perf.raise(admin, pkg.id, 2026)).body.error.details.blockers.map((b: { code: string }) => b.code)).toContain("year_not_ended");
    expect((await perf.raise(admin, pkg.id, 2024)).body.error.details.blockers.map((b: { code: string }) => b.code)).toEqual(["no_earning_days"]);

    // Back to the default.
    expect((await request(app).put("/admin/package-performance/settings").set(sa.headers).send({ minInvestors: null })).body.settings.minInvestors).toBe(5);
    expect((await prisma.auditLog.findMany({ where: { action: "package_performance_settings_changed" } })).length).toBe(2);
  });

  it("a partial first year shows from its first earning day, only with at least 90 days", async () => {
    const { pkg } = await packageWithYear({ start: "2025-09-01", fromQuarter: 2 });
    const admin = await createAdminWith(["admin"]);
    const y = year2025((await perf.admin(admin, pkg.id)).body);
    expect(y).toMatchObject({ from: "2025-09-01", partial: true, label: "From 1 September 2025", canRaise: true });
    expect((await perf.raise(admin, pkg.id, 2025)).body.performanceYear).toMatchObject({ from: "2025-09-01", partial: true, label: "From 1 September 2025" });

    const short = await packageWithYear({ start: "2025-10-15", fromQuarter: 3 });
    expect(year2025((await perf.admin(admin, short.pkg.id)).body).blockers.map((b: { code: string }) => b.code)).toEqual(["partial_year_too_short"]);
  });
});

describe("the approval works the year out again", () => {
  it("refuses with 409 PERFORMANCE_INPUTS_CHANGED when the credits it was made from changed after the raise; nothing is published", async () => {
    const { pkg, holders } = await packageWithYear();
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const raised = await perf.raise(maker, pkg.id, 2025);
    expect(raised.status).toBe(201);

    // A credit the figure was made from is different now (written round the ledger's triggers: no real flow edits a distribution in place).
    const one = await prisma.distribution.findFirstOrThrow({ where: { profitPeriod: { packageId: pkg.id } }, orderBy: { id: "asc" } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.$executeRaw`UPDATE distributions SET credited_amount = credited_amount + 1 WHERE id = ${one.id}::uuid`;
    });

    const detail = await request(app).get(`/admin/approvals/${raised.body.approvalRequest.id}`).set(checker.headers);
    expect(detail.body.description.now.inputsUnchanged).toBe(false);
    const res = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("PERFORMANCE_INPUTS_CHANGED");
    expect((await prisma.packagePerformanceYear.findFirstOrThrow({ where: { packageId: pkg.id } })).status).toBe("pending_approval");
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raised.body.approvalRequest.id } })).status).toBe("pending");
    expect((await perf.investor(holders[0].user.id, pkg.id)).body.years).toEqual([]);
    expect(await prisma.auditLog.count({ where: { action: "package_performance_published" } })).toBe(0);

    // The maker withdraws it and raises the year again on the credits as they are now.
    expect((await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/withdraw`).set(maker.headers).send({})).status).toBe(200);
    expect((await prisma.packagePerformanceYear.findFirstOrThrow({ where: { packageId: pkg.id } })).status).toBe("withdrawn");
    const again = await perf.raise(maker, pkg.id, 2025);
    expect(again.status).toBe(201);
    expect((await approveRequest(checker, again.body.approvalRequest.id)).status).toBe(200);
  });

  it("refuses with 409 PERFORMANCE_NOT_READY when the minimum was raised above the year's investors after the raise", async () => {
    const { pkg } = await packageWithYear();
    const maker = await createAdminWith(["admin"]);
    const raised = await perf.raise(maker, pkg.id, 2025);
    await request(app).put("/admin/package-performance/settings").set((await createAdminWith(["super_admin"])).headers).send({ minInvestors: 6 });
    const res = await approveRequest(await createAdminWith(["admin"]), raised.body.approvalRequest.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("PERFORMANCE_NOT_READY");
  });

  it("a rejected figure settles as rejected and the year can be raised again", async () => {
    const { pkg } = await packageWithYear();
    const maker = await createAdminWith(["admin"]);
    const raised = await perf.raise(maker, pkg.id, 2025);
    expect((await rejectRequest(await createAdminWith(["admin"]), raised.body.approvalRequest.id, "Wait for the audited accounts")).status).toBe(200);
    const view = year2025((await perf.admin(maker, pkg.id)).body);
    expect(view).toMatchObject({ current: null, canRaise: true });
    expect(view.history.map((h: { status: string }) => h.status)).toEqual(["rejected"]);
    expect((await perf.raise(maker, pkg.id, 2025)).status).toBe(201);
  });
});

describe("a reversed period retracts the year", () => {
  it("a published figure is retracted (and kept), a waiting one withdrawn; investors no longer see it", async () => {
    const { pkg, holders, people, periods } = await packageWithYear();
    const sa = await createAdminWith(["super_admin"]);
    expect((await perf.raise(sa, pkg.id, 2025)).status).toBe(201);
    expect((await perf.investor(holders[0].user.id, pkg.id)).body.years).toHaveLength(1);

    const reversal = await periodApi.reverse(people.maker, periods[3].periodId);
    expect(reversal.status).toBe(201);
    expect((await approveRequest(people.checker, reversal.body.approvalRequest.id)).status).toBe(200);

    const row = await prisma.packagePerformanceYear.findFirstOrThrow({ where: { packageId: pkg.id } });
    expect(row).toMatchObject({ status: "retracted", retractedByPeriodId: periods[3].periodId });
    expect(row.publishedAt).not.toBeNull();
    expect((await perf.investor(holders[0].user.id, pkg.id)).body.years).toEqual([]);
    const view = year2025((await perf.admin(sa, pkg.id)).body);
    expect(view.current).toBeNull();
    expect(view.history.map((h: { status: string }) => h.status)).toEqual(["retracted"]);
    expect(view.blockers.map((b: { code: string }) => b.code)).toEqual(["days_not_covered"]);

    // A figure waiting for approval when a period of its year is reversed is withdrawn with its request.
    const republished = await publishAndAccrue(people.maker, people.checker, pkg.id, Q[3], "21");
    const waiting = await perf.raise(await createAdminWith(["admin"]), pkg.id, 2025);
    expect(waiting.status).toBe(201);
    const second = await periodApi.reverse(people.maker, republished.periodId);
    expect((await approveRequest(people.checker, second.body.approvalRequest.id)).status).toBe(200);
    expect((await prisma.packagePerformanceYear.findUniqueOrThrow({ where: { id: waiting.body.performanceYear.id } })).status).toBe("withdrawn");
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: waiting.body.approvalRequest.id } })).status).toBe("withdrawn");
    expect((await prisma.auditLog.findMany({ where: { action: { in: ["package_performance_retracted", "package_performance_withdrawn"] } } })).map((a) => a.action).sort()).toEqual([
      "package_performance_retracted",
      "package_performance_withdrawn",
    ]);
  });
});

describe("what the database refuses", () => {
  it("changing a raised figure, deleting one, a second live figure for a year, and a figure outside the signed ranges", async () => {
    const { pkg } = await packageWithYear();
    const raised = await perf.raise(await createAdminWith(["super_admin"]), pkg.id, 2025);
    const id = raised.body.performanceYear.id as string;
    await expect(prisma.$executeRaw`UPDATE package_performance_years SET average_annual_return_pct = 16.0 WHERE id = ${id}::uuid`).rejects.toThrow(/cannot be changed/);
    await expect(prisma.$executeRaw`UPDATE package_performance_years SET inputs_hash = ${"0".repeat(64)} WHERE id = ${id}::uuid`).rejects.toThrow(/cannot be changed/);
    await expect(prisma.$executeRaw`UPDATE package_performance_years SET status = 'withdrawn', decided_at = ${new Date()} WHERE id = ${id}::uuid`).rejects.toThrow(/only be retracted/);
    await expect(prisma.$executeRaw`DELETE FROM package_performance_years WHERE id = ${id}::uuid`).rejects.toThrow(/cannot be deleted/);

    const row = await prisma.packagePerformanceYear.findUniqueOrThrow({ where: { id } });
    const insert = (overrides: { pct?: string; hash?: string }) => prisma.$transaction(async (tx) => {
      const requestId = (await tx.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId } })).id;
      await tx.$executeRaw`INSERT INTO package_performance_years (id, package_id, year, from_date, to_date, average_annual_return_pct, investor_count, capital_days, credited_total, min_investors, range_min_pct, range_max_pct, inputs_hash, status, raised_by, approval_request_id, created_at)
        VALUES (gen_random_uuid(), ${pkg.id}::uuid, 2025, '2025-01-01', '2025-12-31', ${overrides.pct ?? "15.1"}::numeric, 5, 1, 1, 5, 14, 17, ${overrides.hash ?? "a".repeat(64)}, 'pending_approval', ${row.raisedBy}::uuid, ${requestId}::uuid, ${new Date()})`;
    });
    await expect(insert({})).rejects.toThrow(); // the year already has a live figure (and that request is taken)
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.$executeRaw`UPDATE package_performance_years SET status = 'retracted', retracted_at = ${new Date()}, retracted_by_period_id = (SELECT id FROM profit_periods WHERE package_id = ${pkg.id}::uuid LIMIT 1) WHERE id = ${id}::uuid`;
    });
    // CHECKs are tested before any index, so these name their CHECK even though the reused request id would also clash.
    await expect(insert({ pct: "17.1", hash: "b".repeat(64) })).rejects.toThrow(/range_chk/);
    await expect(insert({ hash: "NOT-A-HASH" })).rejects.toThrow(/inputs_hash_chk/);
  });
});
