import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { quarterOf } from "../../src/dashboard/stats";
import { computeAum } from "../../src/dashboard/aum";
import { authHeaderFor } from "../helpers/auth";
import { createAdmin, createUser } from "../factories/users";
import { createInvestorWithKyc, createActiveInvestment, createWaitingInvestment } from "../factories/dashboard";
import { ensureKycProfile } from "../factories/kyc";
import { createFundedInvestment, createAdminWith, type TestAdmin } from "../factories/refunds";
import { approvedBatch, activeInvestor, dueQuarterScenario, sendApproved, settlement } from "../factories/payouts";
import { createReturnsPackage } from "../factories/returns";

// The dashboards' numbers: each admin role sees only the sections it can act on; an investor sees only their own data and never anything of
// the returns engine.

const adminStats = (admin: TestAdmin) => request(app).get("/admin/dashboard/stats").set(admin.headers);
const investorStats = (userId: string) => request(app).get("/dashboard/stats").set(authHeaderFor(userId));
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

describe("GET /admin/dashboard/stats: who sees what", () => {
  it("each role gets only the sections it can act on; the rest are null", async () => {
    const compliance = await createAdminWith(["compliance_admin"]);
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);
    const moneyKeys = ["money", "aumByMonth", "payoutsDueThisQuarter", "agentIntroducedCapital", "commissionPayable"] as const;
    const peopleKeys = ["investorsByCountry", "kycByStatus", "highRiskInvestors"] as const;

    const c = (await adminStats(compliance)).body;
    for (const k of moneyKeys) expect(c[k], k).toBeNull();
    for (const k of peopleKeys) expect(c[k], k).not.toBeNull();
    const f = (await adminStats(finance)).body;
    for (const k of moneyKeys) expect(f[k], k).not.toBeNull();
    for (const k of peopleKeys) expect(f[k], k).toBeNull();
    // The admin role has full compliance access: both.
    const a = (await adminStats(admin)).body;
    for (const k of [...moneyKeys, ...peopleKeys]) expect(a[k], k).not.toBeNull();
    const s = (await adminStats(superAdmin)).body;
    for (const k of [...moneyKeys, ...peopleKeys]) expect(s[k], k).not.toBeNull();
  });

  it("is closed to investors and the unauthenticated", async () => {
    const { user } = await createUser();
    expect((await request(app).get("/admin/dashboard/stats").set(authHeaderFor(user.id))).status).toBe(403);
    expect((await request(app).get("/admin/dashboard/stats")).status).toBe(401);
    expect((await request(app).get("/admin/dashboard/stats").set({ Authorization: "Bearer nonsense" })).status).toBe(401);
  });
});

describe("the money totals", () => {
  it("committed, received and pending funding count the right investments", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" }); // money in, waiting for activation
    await createWaitingInvestment({ daysAgo: 3, principal: "70000.00" }); // signed, no money yet
    const active = await createActiveInvestment({ principal: "60000.00" });
    const finance = await createAdminWith(["finance_admin"]);
    const body = (await adminStats(finance)).body.money;
    expect(body).toMatchObject({
      currency: "USD",
      committed: { amount: "180000.00", investments: 3 },
      received: { amount: "110000.00" },
      pendingFunding: { amount: "70000.00", investments: 1 },
    });
    expect(funded.investment.id).not.toBe(active.investment.id);
  });
});

describe("AUM by month", () => {
  it("is twelve months, oldest first, and the running month equals the ledger's locked principal; earlier months are read from postings by date", async () => {
    await createActiveInvestment({ principal: "50000.00" });
    const finance = await createAdminWith(["finance_admin"]);
    const rows = (await adminStats(finance)).body.aumByMonth as { month: string; asOf: string; amount: string }[];
    expect(rows).toHaveLength(12);
    expect(rows.map((r) => r.month)).toEqual([...rows.map((r) => r.month)].sort());
    const now = new Date();
    expect(rows[11]).toMatchObject({ month: now.toISOString().slice(0, 7), asOf: isoDay(now), amount: (await computeAum()).capitalLocked.amount });
    expect(rows.slice(0, 11).every((r) => r.amount === "0.00")).toBe(true);

    // Move the activation posting three months back (the ledger refuses edits, as the reset does): from then on the figure shows it, before then it does not.
    const threeAgo = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 10));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.$executeRaw`UPDATE ledger_transactions SET transaction_date = ${threeAgo} WHERE type = 'investment_activation'`;
    });
    const moved = (await adminStats(finance)).body.aumByMonth as { month: string; amount: string }[];
    expect(moved.map((r) => r.amount)).toEqual([...Array(8).fill("0.00"), "50000.00", "50000.00", "50000.00", "50000.00"]);
    expect(moved[8].month).toBe(threeAgo.toISOString().slice(0, 7));
  });
});

describe("payouts due this quarter", () => {
  it("counts the lines whose payment date falls in the current quarter, and the part not yet paid; others and cancelled ones are left out", async () => {
    const people = await createAdminWith(["finance_admin"]);
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-01-01" });
    const now = new Date();
    const { start, end } = quarterOf(now);
    const day = (d: Date, delta: number) => new Date(d.getTime() + delta * 24 * 60 * 60 * 1000);
    const line = (cadenceEnd: Date, status: "scheduled" | "paid" | "cancelled", net: string) =>
      prisma.payout.create({
        data: { investmentId: a.investment.id, status, cadenceEnd, coveredFrom: day(cadenceEnd, -30), coveredThrough: cadenceEnd, grossAmount: net, netAmount: net, createdAt: now, updatedAt: now, ...(status === "paid" ? { paidDate: now } : {}) },
      });
    await line(day(start, -1), "paid", "100.00"); // due on the first day of the quarter
    await line(day(end, -1), "scheduled", "250.50"); // due on its last day
    await line(day(start, -2), "paid", "999.00"); // due the day before it began
    await line(day(end, 0), "paid", "888.00"); // due the day after it ended
    await line(day(start, 5), "cancelled", "777.00"); // cancelled
    // One open line per investment is enforced, so the unpaid ones above are the only open ones.
    const body = (await adminStats(people)).body.payoutsDueThisQuarter;
    expect(body).toEqual({ quarterStart: isoDay(start), quarterEnd: isoDay(end), count: 2, amount: "350.50", notYetPaid: { count: 1, amount: "250.50" } });
  });
});

describe("investors, KYC and risk", () => {
  it("counts cases by type and status, investors by country, and high-risk cases", async () => {
    const a = await createInvestorWithKyc("approved");
    const b = await createInvestorWithKyc("under_review");
    const c = await createInvestorWithKyc("approved");
    const d = await createInvestorWithKyc("rejected");
    await createInvestorWithKyc("draft");
    await ensureKycProfile(c.investorProfile.id, { kycType: "business" });
    await prisma.investorProfile.update({ where: { id: a.investorProfile.id }, data: { country: "GB" } });
    await prisma.investorProfile.update({ where: { id: b.investorProfile.id }, data: { country: "GB" } });
    await prisma.investorProfile.update({ where: { id: c.investorProfile.id }, data: { country: "KE" } });
    await prisma.investorProfile.update({ where: { id: d.investorProfile.id }, data: { country: "PK" } });
    await ensureKycProfile(a.investorProfile.id, { riskLevel: "high" });
    await ensureKycProfile(b.investorProfile.id, { riskLevel: "medium" });
    await ensureKycProfile(d.investorProfile.id, { riskLevel: "high" });

    const body = (await adminStats(await createAdminWith(["compliance_admin"]))).body;
    expect(body.kycByStatus.individual).toEqual({ draft: 1, submitted: 0, under_review: 1, awaiting_second_approval: 0, approved: 1, rejected: 1, more_info_requested: 0 });
    expect(body.kycByStatus.business).toEqual({ draft: 0, submitted: 0, under_review: 0, awaiting_second_approval: 0, approved: 1, rejected: 0, more_info_requested: 0 });
    expect(body.highRiskInvestors).toBe(2);
    const gb = body.investorsByCountry.find((x: { country: string }) => x.country === "GB");
    expect(gb).toEqual({ country: "GB", investors: 2, approved: 1 });
    expect(body.investorsByCountry[0].country).toBe("GB"); // most investors first
    expect(body.investorsByCountry.reduce((t: number, x: { investors: number }) => t + x.investors, 0)).toBe(5);
  });
});

describe("investors by country: the KYC form's country, not the account's", () => {
  const countries = async () => {
    const body = (await adminStats(await createAdminWith(["compliance_admin"]))).body;
    return Object.fromEntries(body.investorsByCountry.map((x: { country: string; investors: number; approved: number }) => [x.country, { investors: x.investors, approved: x.approved }])) as Record<string, { investors: number; approved: number }>;
  };
  const withCase = async (profileCountry: string, kyc: Record<string, unknown>, status: "draft" | "approved" | "under_review" = "approved") => {
    const person = await createInvestorWithKyc(status);
    await prisma.investorProfile.update({ where: { id: person.investorProfile.id }, data: { country: profileCountry } });
    await ensureKycProfile(person.investorProfile.id, kyc);
    return person;
  };

  it("an individual counts under the country of residence on the form, whatever country the account was opened with", async () => {
    await withCase("GB", { countryOfResidence: "KE" });
    await withCase("GB", { countryOfResidence: "KE" }, "under_review");
    await withCase("US", { countryOfResidence: "AE" });
    const found = await countries();
    expect(found.KE).toEqual({ investors: 2, approved: 1 });
    expect(found.AE).toEqual({ investors: 1, approved: 1 });
    expect(found.GB).toBeUndefined();
    expect(found.US).toBeUndefined();
  });

  it("reads a typed country as its code: a code in any case, a name, a common short name", async () => {
    await withCase("US", { countryOfResidence: "gb" });
    await withCase("US", { countryOfResidence: "United Kingdom" });
    await withCase("US", { countryOfResidence: "  uk " });
    await withCase("US", { countryOfResidence: "united arab emirates" });
    await withCase("US", { countryOfResidence: "Narnia" });
    const found = await countries();
    expect(found.GB.investors).toBe(3);
    expect(found.AE.investors).toBe(1);
    expect(found.Narnia.investors).toBe(1); // not placed: counted under what was typed
  });

  it("a business counts under its country of incorporation, not the signatory's residence", async () => {
    const company = await withCase("GB", { kycType: "business", countryOfResidence: "GB" });
    const kyc = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: company.investorProfile.id } });
    await prisma.companyKyc.create({ data: { kycProfileId: kyc.id, companyName: "Acme Holdings Ltd", jurisdiction: "Kenya" } });
    const found = await countries();
    expect(found.KE).toEqual({ investors: 1, approved: 1 });
    expect(found.GB).toBeUndefined();
  });

  it("the account's own country is used only while the case has no answer yet; with none anywhere it is \"unknown\"", async () => {
    await withCase("PK", { countryOfResidence: null, submittedAt: null }, "draft");
    await withCase("", { countryOfResidence: null, submittedAt: null }, "draft");
    const company = await withCase("GB", { kycType: "business", countryOfResidence: null, submittedAt: null }, "draft");
    expect(company.investorProfile.id).toBeTruthy(); // a business with no company details yet: the account's country
    const found = await countries();
    expect(found.PK).toEqual({ investors: 1, approved: 0 });
    expect(found.GB).toEqual({ investors: 1, approved: 0 });
    expect(found.unknown).toEqual({ investors: 1, approved: 0 });
  });

  it("is still for compliance roles only", async () => {
    await withCase("GB", { countryOfResidence: "KE" });
    expect((await adminStats(await createAdminWith(["finance_admin"]))).body.investorsByCountry).toBeNull();
    for (const roles of [["compliance_admin"], ["admin"]]) {
      expect((await adminStats(await createAdminWith(roles))).body.investorsByCountry).not.toBeNull();
    }
    expect((await request(app).get("/admin/dashboard/stats").set(authHeaderFor((await createUser()).user.id))).status).toBe(403);
  });
});

describe("a matured investment in the investor's own numbers", () => {
  it("shows its final payout as due today at the earliest, and leaves it out of the projection at maturity", async () => {
    const s = await dueQuarterScenario({ principal: "100000.00" });
    const running = await activeInvestor(s.pkg.id, { start: "2026-01-01", maturity: "2027-01-01", principal: "80000.00" });
    // The first investment matured on 1 Jul 2026 and has been settled; no payout was ever built for it.
    await prisma.investment.update({ where: { id: s.investor.investment.id }, data: { status: "matured", maturityDate: new Date("2026-07-01T00:00:00Z") } });
    const now = new Date("2026-10-13T09:00:00Z");

    const { getInvestorStats } = await import("../../src/dashboard/stats");
    const matured = await getInvestorStats(s.investor.user.id, now);
    expect(matured.upcomingPayouts).toHaveLength(1);
    expect(matured.upcomingPayouts[0]).toMatchObject({ investmentId: s.investor.investment.id, state: "being_prepared", expectedDate: "2026-10-13", periodEnd: "2026-06-30" });
    expect(matured.projectedAtMaturity.investments).toEqual([]);
    expect(matured.projectedAtMaturity.total).toEqual({ principal: "0.00", min: "0.00", max: "0.00" });

    // A running investment still projects, and its next payout keeps its own date.
    const other = await getInvestorStats(running.user.id, now);
    expect(other.projectedAtMaturity.investments.map((i: { investmentId: string }) => i.investmentId)).toEqual([running.investment.id]);
    expect(other.projectedAtMaturity.total.principal).toBe("80000.00");
  });
});

describe("GET /dashboard/stats: the investor's own numbers", () => {
  it("shows upcoming payouts, payouts paid by month, the projection at maturity and the member-since day, from the range signed for", async () => {
    const s = await dueQuarterScenario({ principal: "100000.00" });
    const batch = await approvedBatch(s);
    expect(await sendApproved()).toBe(1);
    await settlement(batch.lines[0].id, "payout.transfer.paid");
    const paid = await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } });

    const userId = s.investor.user.id;
    const res = await investorStats(userId);
    expect(res.status).toBe(200);
    expect(res.body.memberSince).toBe(isoDay(s.investor.user.createdAt));
    expect(res.body.paidByMonth).toHaveLength(12);
    expect(res.body.paidByMonth[11]).toEqual({ month: new Date().toISOString().slice(0, 7), amount: paid.netAmount.toFixed(2) });
    expect(res.body.paidByMonth.slice(0, 11).every((m: { amount: string }) => m.amount === "0.00")).toBe(true);

    expect(res.body.upcomingPayouts).toHaveLength(1);
    expect(res.body.upcomingPayouts[0]).toMatchObject({ investmentId: s.investor.investment.id, internalRef: s.investor.investment.internalRef, state: expect.any(String), expectedDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(Number(res.body.upcomingPayouts[0].range.min)).toBeLessThanOrEqual(Number(res.body.upcomingPayouts[0].range.max));

    const projected = res.body.projectedAtMaturity;
    expect(projected.investments).toHaveLength(1);
    expect(projected.total.principal).toBe("100000.00");
    // Principal plus the payouts still to come: more than the principal, and the same as the portfolio's own remaining range.
    const portfolio = (await request(app).get("/portfolio").set(authHeaderFor(userId))).body.totals.remaining.range;
    expect(projected.total.min).toBe((100000 + Number(portfolio.min)).toFixed(2));
    expect(projected.total.max).toBe((100000 + Number(portfolio.max)).toFixed(2));
    expect(Number(projected.total.min)).toBeGreaterThan(100000);
    expect(Number(projected.total.max)).toBeGreaterThanOrEqual(Number(projected.total.min));
  });

  it("is the investor's own and nobody else's, and carries nothing of the returns engine", async () => {
    const { pkg } = await createReturnsPackage();
    const mine = await activeInvestor(pkg.id, { fullName: "Mine Mira", principal: "100000.00" });
    const theirs = await activeInvestor(pkg.id, { fullName: "Theirs Tariq", principal: "250000.00" });
    const a = (await investorStats(mine.user.id)).body;
    const b = (await investorStats(theirs.user.id)).body;
    expect(a.projectedAtMaturity.total.principal).toBe("100000.00");
    expect(b.projectedAtMaturity.total.principal).toBe("250000.00");
    expect(a.upcomingPayouts.map((p: { investmentId: string }) => p.investmentId)).toEqual([mine.investment.id]);
    expect(JSON.stringify(a)).not.toContain(theirs.investment.id);
    expect(JSON.stringify(a)).not.toMatch(/rateAnnual|investorShare|bricketx|buffer|advance|split|floor|cap\b|distribution|profitPeriod/i);

    // Someone with no investments gets empty lists, not an error.
    const none = await createUser();
    const empty = (await investorStats(none.user.id)).body;
    expect(empty.upcomingPayouts).toEqual([]);
    expect(empty.projectedAtMaturity).toEqual({ investments: [], total: { principal: "0.00", min: "0.00", max: "0.00" } });
    expect(empty.paidByMonth).toHaveLength(12);
  });

  it("is for investors only", async () => {
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).get("/dashboard/stats").set(admin.headers)).status).toBe(403);
    expect((await request(app).get("/dashboard/stats")).status).toBe(401);
  });
});

describe("GET /admin/admins/assignable", () => {
  it("lists active admin and super admin users as {id, name} for any admin role, and no one else", async () => {
    const named = await createAdmin({ roles: ["admin"] });
    await prisma.user.update({ where: { id: named.user.id }, data: { displayName: "Amina Admin" } });
    const unnamed = await createAdmin({ roles: ["admin"] });
    const sup = await createAdmin({ roles: ["super_admin"] });
    const financeOnly = await createAdmin({ roles: ["finance_admin"] });
    const complianceOnly = await createAdmin({ roles: ["compliance_admin"] });
    const inactive = await createAdmin({ roles: ["admin"] });
    await prisma.user.update({ where: { id: inactive.user.id }, data: { status: "inactive" } });
    const pending = await createAdmin({ roles: ["admin"] });
    await prisma.user.update({ where: { id: pending.user.id }, data: { passwordPending: true } });
    const investor = await createUser();

    for (const roles of [["compliance_admin"], ["finance_admin"], ["admin"]]) {
      const caller = await createAdminWith(roles);
      const res = await request(app).get("/admin/admins/assignable").set(caller.headers);
      expect(res.status).toBe(200);
      const ids = res.body.admins.map((a: { id: string }) => a.id);
      expect(ids).toEqual(expect.arrayContaining([named.user.id, unnamed.user.id, sup.user.id]));
      for (const id of [financeOnly.user.id, complianceOnly.user.id, inactive.user.id, pending.user.id, investor.user.id])
        expect(ids).not.toContain(id);
      expect(res.body.admins.find((a: { id: string }) => a.id === named.user.id)).toEqual({ id: named.user.id, name: "Amina Admin" });
      expect(res.body.admins.find((a: { id: string }) => a.id === unnamed.user.id)).toEqual({ id: unnamed.user.id, name: unnamed.user.email });
      for (const a of res.body.admins) expect(Object.keys(a).sort()).toEqual(["id", "name"]);
    }
    const asSuper = await request(app).get("/admin/admins/assignable").set(authHeaderFor(sup.user.id, { roles: ["super_admin"] }));
    expect(asSuper.status).toBe(200);
  });

  it("is closed to investors and the unauthenticated, and does not weaken the super admin's own list", async () => {
    const { user } = await createUser();
    expect((await request(app).get("/admin/admins/assignable").set(authHeaderFor(user.id))).status).toBe(403);
    expect((await request(app).get("/admin/admins/assignable")).status).toBe(401);
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).get("/admin/admins").set(admin.headers)).status).toBe(403);
  });
});
