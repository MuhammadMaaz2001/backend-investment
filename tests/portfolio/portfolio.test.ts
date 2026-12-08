import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getPortfolio } from "../../src/portfolio/service";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor } from "../factories/users";
import { Q1, Q2, createActiveFor, createReturnsPackage, publishAndAccrue } from "../factories/returns";
import { AFTER_Q1, activeInvestor, approvedBatch, buildAsOf, day, dueQuarterScenario, payoutAdmins, payoutApi, sendApproved, settlement } from "../factories/payouts";
import { approveRequest } from "../factories/refunds";

// The investor's read model (GET /portfolio): what is paid, what is next, what is still to come, all from the range
// frozen at signing, the principal and the calendar. Figures are hand-computed in tests/portfolio/outlook.test.ts; here
// they are checked against real investments, payout lines and settlements.

const only = (portfolio: Awaited<ReturnType<typeof getPortfolio>>) => portfolio.investments[0];

describe("a first payout", () => {
  it("shows the signed range, the date the first payout is due and its range, and nothing paid", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-01-01" });
    const p = await getPortfolio(a.user.id, day("2026-02-10"));

    expect(only(p)).toMatchObject({
      id: a.investment.id,
      internalRef: a.investment.internalRef,
      status: "active",
      principal: "100000.00",
      startDate: "2026-01-01",
      maturityDate: "2029-01-01",
      payoutFrequency: "quarterly",
      annualReturnRange: { minPct: "14.00", maxPct: "17.00" },
      paid: { total: "0.00", count: 0, lastPaidDate: null },
      nextPayout: { state: "scheduled", expectedDate: "2026-04-01", periodEnd: "2026-03-31", range: { min: "3452.00", max: "4192.00" }, amount: null },
      remaining: { range: { min: "42038.00", max: "51047.00" } }, // 1,096 days
    });
    expect(p.totals).toMatchObject({
      committed: "100000.00",
      paidToDate: "0.00",
      remaining: { range: { min: "42038.00", max: "51047.00" } },
      counts: { active: 1, matured: 0, inProgress: 0 },
      nextPayout: { investmentId: a.investment.id, internalRef: a.investment.internalRef, expectedDate: "2026-04-01" },
    });
  });

  it.each([
    ["half_yearly", "2026-06-30", "2026-07-01", "6942.00", "8431.00"],
    ["yearly", "2026-12-31", "2027-01-01", "14000.00", "17000.00"],
  ] as const)("%s: the first payout is for %s", async (frequency, periodEnd, due, min, max) => {
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-01-01", frequency });
    const next = only(await getPortfolio(a.user.id, day("2026-02-10"))).nextPayout;
    expect(next).toMatchObject({ state: "scheduled", periodEnd, expectedDate: due, range: { min, max } });
  });
});

describe("an investment waiting for a profit period", () => {
  it("is being prepared from its date on, with the range and no amount, and publishing a period changes nothing it shows", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-01-01" });

    const before = await getPortfolio(a.user.id, day("2026-04-10"));
    expect(only(before).nextPayout).toEqual({ state: "being_prepared", expectedDate: "2026-04-01", periodEnd: "2026-03-31", range: { min: "3452.00", max: "4192.00" }, amount: null, holdMessage: null });

    // a period is published and accrued at a rate far below the floor, then another far above the cap: the portfolio does not move
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "5");
    expect(await getPortfolio(a.user.id, day("2026-04-10"))).toEqual(before);
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q2, "40");
    expect(await getPortfolio(a.user.id, day("2026-04-10"))).toEqual(before);
    expect(await prisma.distribution.count()).toBe(2); // they really were accrued
  });
});

describe("a payout line as it moves", () => {
  it("shows no amount while the line is a draft or held, the amount once it is raised, on its way when sent, and the next payout once paid", async () => {
    const s = await dueQuarterScenario({ rate: "22" });
    const userId = s.investor.user.id;
    const at = day("2026-04-05");

    await buildAsOf(AFTER_Q1, s.maker.user.id);
    const line = await prisma.payout.findFirstOrThrow({ where: { investmentId: s.investor.investment.id } });
    expect(line.status).toBe("scheduled");
    expect(only(await getPortfolio(userId, at)).nextPayout).toMatchObject({ state: "being_prepared", expectedDate: "2026-04-01", amount: null });

    // held by an administrator: the same, and nothing about a hold is in the response
    expect((await payoutApi.hold(s.maker, line.id, "A private reason for the hold")).status).toBe(200);
    const held = await getPortfolio(userId, at);
    expect(only(held).nextPayout).toMatchObject({ state: "being_prepared", amount: null });
    expect(JSON.stringify(held)).not.toMatch(/held|admin_hold|private reason|compliance/i);
    expect((await payoutApi.release(s.maker, line.id)).status).toBe(200);
    const rebuilt = await buildAsOf(AFTER_Q1, s.maker.user.id); // a released line waits for the next build

    const raised = await payoutApi.raise(s.maker, rebuilt.batchId!);
    expect(raised.status).toBe(201);
    const net = (await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).netAmount.toFixed(2);
    expect(net).toBe("3797.26"); // 22% for 90 days is 5,424.66; the investor's 70% is 3,797.26, inside the 3,452.05-4,191.78 range
    expect(only(await getPortfolio(userId, at)).nextPayout).toMatchObject({ state: "being_prepared", amount: net });

    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect(only(await getPortfolio(userId, at)).nextPayout).toMatchObject({ state: "being_prepared", amount: net });

    expect(await sendApproved()).toBe(1);
    expect(only(await getPortfolio(userId, at)).nextPayout).toMatchObject({ state: "on_its_way", amount: net, expectedDate: "2026-04-01" });
    expect(only(await getPortfolio(userId, at)).paid).toMatchObject({ total: "0.00", count: 0 });

    await settlement(line.id, "payout.transfer.paid");
    const paid = await getPortfolio(userId, day("2026-04-20"));
    expect(only(paid).paid).toMatchObject({ total: net, count: 1 });
    expect(only(paid).nextPayout).toEqual({ state: "scheduled", expectedDate: "2026-07-01", periodEnd: "2026-06-30", range: { min: "3490.00", max: "4239.00" }, amount: null, holdMessage: null });
    expect(paid.totals.paidToDate).toBe(net);
    // 1,006 days are left of the 1,096 (38,586.30 and 46,854.79)
    expect(only(paid).remaining).toEqual({ range: { min: "38586.00", max: "46855.00" } });
  });
});

describe("a matured investment", () => {
  it("has its final payout due on the maturity date, and nothing next once it is paid", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-01-01", maturity: "2026-05-01" });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    await prisma.investment.update({ where: { id: a.investment.id }, data: { status: "matured" } });

    // the March quarter is paid first; the last 30 days wait for their profit period
    const first = await approvedBatch(people, day("2026-05-02"));
    expect(first.lines[0].isFinal).toBe(false);
    expect(await sendApproved()).toBe(1);
    await settlement(first.lines[0].id, "payout.transfer.paid");

    // Due on the maturity date (1 May) - but the profit period that covers those 30 days (April to June) is not published, so it cannot be built before
    // that period ends: expected the day after, 1 July. Never a date in the past.
    const waiting = only(await getPortfolio(a.user.id, day("2026-05-10")));
    expect(waiting.status).toBe("matured");
    expect(waiting.nextPayout).toEqual({ state: "being_prepared", expectedDate: "2026-07-01", periodEnd: "2026-04-30", range: { min: "1150.00", max: "1398.00" }, amount: null, holdMessage: null });
    expect(waiting.remaining).toEqual({ range: { min: "1150.00", max: "1398.00" } });

    await publishAndAccrue(people.maker, people.checker, pkg.id, Q2, "22");
    // With that period published and applied nothing is awaited: it is due, shown as the day it is looked at.
    expect(only(await getPortfolio(a.user.id, day("2026-05-10"))).nextPayout).toMatchObject({ state: "being_prepared", expectedDate: "2026-05-10" });
    const second = await approvedBatch(people, day("2026-05-02"));
    expect(second.lines).toHaveLength(1);
    expect(second.lines[0].isFinal).toBe(true);
    expect(await sendApproved()).toBe(1);
    await settlement(second.lines[0].id, "payout.transfer.paid");

    const done = await getPortfolio(a.user.id, day("2026-05-20"));
    expect(only(done)).toMatchObject({ status: "matured", paid: { count: 2 }, nextPayout: null, remaining: { range: { min: "0.00", max: "0.00" } } });
    expect(done.totals).toMatchObject({ nextPayout: null, counts: { active: 0, matured: 1, inProgress: 0 } });
    expect(done.totals.paidToDate).toBe(only(done).paid!.total);
  });
});

describe("what the portfolio covers", () => {
  it("lists investments that are not running yet without any payout figures, and counts them as in progress", async () => {
    const { pkg } = await createReturnsPackage();
    const investor = await createApprovedInvestor({ fullName: "Amara Okafor" });
    const created = await createActiveFor(pkg.id, { investor, start: "2026-01-01" });
    await prisma.investment.update({ where: { id: created.investment.id }, data: { status: "pending_funding", startDate: null, maturityDate: null, lockInEnd: null } });

    const p = await getPortfolio(investor.user.id, day("2026-02-10"));
    expect(only(p)).toMatchObject({ status: "pending_funding", paid: null, nextPayout: null, remaining: null, annualReturnRange: { minPct: "14.00", maxPct: "17.00" } });
    expect(p.totals).toMatchObject({ committed: "100000.00", activeCapital: "0.00", counts: { active: 0, matured: 0, inProgress: 1 }, nextPayout: null });
  });

  it("leaves out a draft", async () => {
    const { pkg } = await createReturnsPackage();
    const investor = await createApprovedInvestor({ fullName: "Amara Okafor" });
    const created = await createActiveFor(pkg.id, { investor, start: "2026-01-01" });
    await prisma.investment.update({ where: { id: created.investment.id }, data: { status: "draft" } });
    expect((await getPortfolio(investor.user.id)).investments).toEqual([]);
  });

  it("adds up several investments: the soonest next payout and the totals", async () => {
    const { pkg } = await createReturnsPackage();
    const investor = await createApprovedInvestor({ fullName: "Amara Okafor" });
    const quarterly = await createActiveFor(pkg.id, { investor, start: "2026-01-01", principal: "100000.00" });
    await prisma.investment.update({ where: { id: quarterly.investment.id }, data: { payoutFrequency: "quarterly" } });
    const yearly = await createActiveFor(pkg.id, { investor, start: "2026-01-01", principal: "50000.00" });
    await prisma.investment.update({ where: { id: yearly.investment.id }, data: { payoutFrequency: "yearly" } });

    const p = await getPortfolio(investor.user.id, day("2026-02-10"));
    expect(p.investments).toHaveLength(2);
    expect(p.totals.committed).toBe("150000.00");
    expect(p.totals.nextPayout).toMatchObject({ investmentId: quarterly.investment.id, expectedDate: "2026-04-01" });
    // 100,000: 42038-51047 for 1,096 days; 50,000 half of that
    expect(p.totals.remaining.range).toEqual({ min: "63057.00", max: "76571.00" }); // 42038 + 21019, 51047 + 25524 (rounded per investment)
  });
});

describe("ownership", () => {
  it("one investor never sees another's investments, payouts or totals", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { fullName: "Amara Okafor" });
    const b = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");

    const mine = await request(app).get("/portfolio").set(authHeaderFor(a.user.id, { roles: ["investor"] }));
    expect(mine.status).toBe(200);
    expect(mine.body.investments).toHaveLength(1);

    const theirs = await request(app).get("/portfolio").set(authHeaderFor(b.user.id, { roles: ["investor"] }));
    expect(theirs.status).toBe(200);
    expect(theirs.body.investments).toEqual([]);
    expect(theirs.body.totals).toMatchObject({ committed: "0.00", activeCapital: "0.00", paidToDate: "0.00", nextPayout: null });
    expect(JSON.stringify(theirs.body)).not.toContain(a.investment.internalRef);
  });

  it("needs a signed-in user", async () => {
    expect((await request(app).get("/portfolio")).status).toBe(401);
    expect((await request(app).get("/portfolio/activity")).status).toBe(401);
  });
});
