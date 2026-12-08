import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getInvestorStats } from "../../src/dashboard/stats";
import { authHeaderFor } from "../helpers/auth";
import { buildDepositReversedEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { createApprovedInvestor } from "../factories/users";
import { createTestInvestment } from "../factories/investments";
import { createReturnsPackage } from "../factories/returns";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { approveRequest, createAdminWith, createInvestorWithPayoutAccount, deliverDeposit, overpaymentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";
import { activateFunded } from "../factories/dashboard";
import { activeInvestor, approvedBatch, dueQuarterScenario, sendApproved, settlement as payoutSettlement } from "../factories/payouts";
import { approvedWithdrawal, maturedInvestment, payFinalPayout, sendQueued, settle, settlementApi, withdrawalSettlement } from "../factories/maturity";

// The investor dashboard's additions: what their capital is worth now (/portfolio totals), where it sits by category and every payout still
// expected by month (/dashboard/stats), their tickets by state (/tickets/summary) and the money that moved to or from their bank
// (/portfolio/transactions). Each is the caller's own and nobody else's.

const as = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });
const totals = async (userId: string) => (await request(app).get("/portfolio").set(as(userId))).body.totals as Record<string, string>;
const value = async (userId: string) => {
  const t = await totals(userId);
  return { activeCapital: t.activeCapital, withdrawable: t.withdrawable, withdrawalOnItsWay: t.withdrawalOnItsWay, currentValue: t.currentValue };
};
const stats = async (userId: string) => (await request(app).get("/dashboard/stats").set(as(userId))).body;
type Txn = { id: string; at: string; kind: string; direction: string; amount: string; investmentId: string; internalRef: string };
const transactions = async (userId: string, query: Record<string, string> = {}) => request(app).get("/portfolio/transactions").query(query).set(as(userId));
const kinds = (items: Txn[]) => items.map((i) => `${i.kind} ${i.direction} ${i.amount}`);

describe("GET /portfolio totals: withdrawable, a withdrawal on its way, and the current value", () => {
  it("an active investment is all locked; nothing to withdraw", async () => {
    const a = await createRealActivatedInvestment({ principal: "50000.00" });
    expect(await value(a.user.id)).toEqual({ activeCapital: "50000.00", withdrawable: "0.00", withdrawalOnItsWay: "0.00", currentValue: "50000.00" });
    // Someone with nothing yet gets zeros.
    const none = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    expect(await value(none.user.id)).toEqual({ activeCapital: "0.00", withdrawable: "0.00", withdrawalOnItsWay: "0.00", currentValue: "0.00" });
  });

  it("through maturity the principal is counted once at every step - matured, settled, a withdrawal approved - and leaves once the withdrawal is paid", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const P = "100000.00";
    expect(await value(m.user.id)).toEqual({ activeCapital: P, withdrawable: "0.00", withdrawalOnItsWay: "0.00", currentValue: P });

    // The settlement moves it from locked to withdrawable (one ledger transaction): the sum does not move.
    const settled = await settle(m.maker, m.checker, m.investment.id);
    expect(await value(m.user.id)).toEqual({ activeCapital: "0.00", withdrawable: P, withdrawalOnItsWay: "0.00", currentValue: P });
    // Profit is never part of it: paying the final payout changes none of the three.
    const payout = await payFinalPayout(m);
    expect(await value(m.user.id)).toEqual({ activeCapital: "0.00", withdrawable: P, withdrawalOnItsWay: "0.00", currentValue: P });

    const { withdrawal } = await approvedWithdrawal({ ...m, settlement: settled });
    expect(await value(m.user.id)).toEqual({ activeCapital: "0.00", withdrawable: "0.00", withdrawalOnItsWay: P, currentValue: P });
    await sendQueued(); // with the bank: still on its way
    expect((await value(m.user.id)).withdrawalOnItsWay).toBe(P);
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect(await value(m.user.id)).toEqual({ activeCapital: "0.00", withdrawable: "0.00", withdrawalOnItsWay: "0.00", currentValue: "0.00" });

    // The money that moved: the deposit in, the payout and the withdrawal out, newest first.
    const res = await transactions(m.user.id);
    expect(res.status).toBe(200);
    expect(kinds(res.body.items)).toEqual([`withdrawal_paid out ${P}`, `payout_paid out ${payout.netAmount.toFixed(2)}`, `deposit_received in ${P}`]);
    for (const item of res.body.items) expect(item).toMatchObject({ investmentId: m.investment.id, internalRef: m.investment.internalRef });
    await expectLedgerConsistent();
  });

  it("after an advance deduction, withdrawable is the amount due the investor is already shown, and nothing more", async () => {
    const m = await maturedInvestment({ scenario: "advance" });
    const preview = (await settlementApi.preview(m.maker, m.investment.id)).body;
    expect(Number(preview.advanceOutstanding)).toBeGreaterThan(100);
    const s = await settle(m.maker, m.checker, m.investment.id, { advanceDeduction: "100.00", reason: "Agreed with the investor at the maturity meeting" });
    expect(s.amountDue.toFixed(2)).toBe("99900.00");
    expect(await value(m.user.id)).toEqual({ activeCapital: "0.00", withdrawable: "99900.00", withdrawalOnItsWay: "0.00", currentValue: "99900.00" });
    const view = (await request(app).get(`/investments/${m.investment.id}/maturity`).set(as(m.user.id))).body.maturity;
    expect(view.amountDue).toBe("99900.00");
  });
});

describe("GET /dashboard/stats allocationByCategory: where the running capital sits", () => {
  it("adds up what each running investment deployed into each category at activation; a later change to a package's mix does not change it", async () => {
    const a = await createRealActivatedInvestment({ weights: ["0.7000", "0.3000"], principal: "50000.00", fullName: "Amara Okafor" });
    const second = await createReturnsPackage({ weights: ["1.0000"], name: "Second package" });
    await createRealActivatedInvestment({ principal: "60000.00", existing: { investor: a, pkg: second.pkg, categories: second.categories } });
    const [big, small] = a.categories;

    const allocation = (await stats(a.user.id)).allocationByCategory;
    expect(allocation).toEqual([
      { categoryId: second.categories[0].id, name: second.categories[0].name, amount: "60000.00", share: "0.5455" },
      { categoryId: big.id, name: big.name, amount: "35000.00", share: "0.3182" },
      { categoryId: small.id, name: small.name, amount: "15000.00", share: "0.1364" },
    ]);
    // The amounts add up to the capital locked in those investments.
    expect((await totals(a.user.id)).activeCapital).toBe("110000.00");

    await prisma.packageAllocation.updateMany({ where: { packageId: a.pkg.id }, data: { weight: "0.5000" } });
    expect((await stats(a.user.id)).allocationByCategory).toEqual(allocation);
  });

  it("an investment matured but not yet settled still counts; once settled it does not; another investor's never does", async () => {
    const m = await maturedInvestment({ scenario: "none", weights: ["0.6000", "0.4000"] });
    const other = await createRealActivatedInvestment({ principal: "70000.00", fullName: "Bola Adeyemi" });
    const before = (await stats(m.user.id)).allocationByCategory;
    expect(before.map((c: { amount: string }) => c.amount)).toEqual(["60000.00", "40000.00"]);
    expect(JSON.stringify(before)).not.toContain(other.categories[0].id);

    await settle(m.maker, m.checker, m.investment.id);
    expect((await stats(m.user.id)).allocationByCategory).toEqual([]);
    expect((await stats(other.user.id)).allocationByCategory).toEqual([{ categoryId: other.categories[0].id, name: other.categories[0].name, amount: "70000.00", share: "1.0000" }]);
  });

  it("nothing before activation", async () => {
    const { pkg } = await createReturnsPackage();
    const investor = await createApprovedInvestor({ fullName: "Amara Okafor" });
    await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, status: "pending_funding" });
    expect((await stats(investor.user.id)).allocationByCategory).toEqual([]);
  });
});

describe("GET /dashboard/stats upcomingByMonth: every payout still expected, by month", () => {
  const row = (rows: { month: string }[], month: string) => rows.find((r) => r.month === month);

  it("lists twelve months from this one and every payout in them, each worked out as the next payout is", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-01-01", maturity: "2027-01-01", principal: "100000.00" });
    const s = await getInvestorStats(a.user.id, new Date("2026-02-10T09:00:00Z"));
    expect(s.upcomingByMonth.map((r) => r.month)).toEqual(["2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01"]);
    // Not only the next one: all four quarters, the last being the final payout on the maturity date. Ranges as in the portfolio (14-17% a year).
    expect(s.upcomingByMonth.filter((r) => r.count > 0)).toEqual([
      { month: "2026-04", min: "3452.00", max: "4192.00", amount: null, count: 1 },
      { month: "2026-07", min: "3490.00", max: "4239.00", amount: null, count: 1 },
      { month: "2026-10", min: "3528.00", max: "4285.00", amount: null, count: 1 },
      { month: "2027-01", min: "3528.00", max: "4285.00", amount: null, count: 1 },
    ]);
    expect(row(s.upcomingByMonth, "2026-03")).toEqual({ month: "2026-03", min: "0.00", max: "0.00", amount: null, count: 0 });
    // The first is the next payout the dashboard already shows.
    expect(s.upcomingPayouts[0]).toMatchObject({ expectedDate: "2026-04-01", range: { min: "3452.00", max: "4192.00" } });
    // Twelve months is the horizon: a payout later than that is not in it.
    const later = await getInvestorStats(a.user.id, new Date("2025-11-15T00:00:00Z"));
    expect(later.upcomingByMonth.reduce((t, r) => t + r.count, 0)).toBe(3);
  });

  it("shows the amount once the payout is raised; one prepared after its expected day counts in this month; another investor's are not counted", async () => {
    const s = await dueQuarterScenario({ principal: "100000.00" });
    const theirs = await activeInvestor(s.pkg.id, { fullName: "Bola Adeyemi", principal: "250000.00" });
    const batch = await approvedBatch(s); // Q1, raised and approved
    const line = batch.lines.find((l) => l.investmentId === s.investor.investment.id)!;

    const mine = await getInvestorStats(s.investor.user.id, new Date("2026-04-20T00:00:00Z"));
    expect(row(mine.upcomingByMonth, "2026-04")).toEqual({ month: "2026-04", min: "3452.00", max: "4192.00", amount: line.netAmount.toFixed(2), count: 1 });
    expect(row(mine.upcomingByMonth, "2026-07")).toMatchObject({ amount: null, count: 1 });
    expect(mine.upcomingByMonth.reduce((t, r) => t + r.count, 0)).toBe(4); // Q1 to Q4 2026 of a three-year investment, nobody else's

    // Seen in May, the approved Q1 payout is still being prepared: it counts in May, with its amount.
    const may = await getInvestorStats(s.investor.user.id, new Date("2026-05-05T00:00:00Z"));
    expect(may.upcomingByMonth[0]).toEqual({ month: "2026-05", min: "3452.00", max: "4192.00", amount: line.netAmount.toFixed(2), count: 1 });

    // The other investor's line is theirs alone.
    const other = await getInvestorStats(theirs.user.id, new Date("2026-04-20T00:00:00Z"));
    expect(row(other.upcomingByMonth, "2026-04")!.amount).not.toBe(line.netAmount.toFixed(2));
    expect(JSON.stringify(other)).not.toContain(s.investor.investment.id);
  });

  it("over HTTP: twelve months starting with the current one", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-01-01" });
    const body = await stats(a.user.id);
    expect(body.upcomingByMonth).toHaveLength(12);
    expect(body.upcomingByMonth[0].month).toBe(new Date().toISOString().slice(0, 7));
  });
});

describe("GET /portfolio/transactions: money to and from the investor's bank", () => {
  it("an overpayment: the whole deposit in, the excess refunded out; a refund that came back would not show", async () => {
    const a = await createRealActivatedInvestment({ principal: "50000.00", amount: 50500 });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, overpaymentRefundBody(a.investment.id));
    expect(await sendApprovedRefunds()).toBe(1);
    const res = await transactions(a.user.id);
    expect(kinds(res.body.items)).toEqual(["refund_sent out 500.00", "deposit_received in 50500.00"]);
    expect(res.body.nextCursor).toBeNull();
    for (const item of res.body.items) expect(Object.keys(item).sort()).toEqual(["amount", "at", "direction", "id", "internalRef", "investmentId", "kind"]);

    await prisma.refund.updateMany({ where: { investmentId: a.investment.id }, data: { status: "returned" } });
    expect(kinds((await transactions(a.user.id)).body.items)).toEqual(["deposit_received in 50500.00"]);
  });

  it("a second deposit on a short investment is a top-up; a shortfall the company absorbed is not money that moved", async () => {
    const investor = await createInvestorWithPayoutAccount({ fullName: "Amara Okafor" });
    const { pkg } = await createReturnsPackage();
    const inv = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, principal: "50000.00", status: "pending_funding" });
    await deliverDeposit({ amount: 40000, reference: inv.internalRef, payerName: investor.investorProfile.fullName });
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe("funding_shortfall");
    await deliverDeposit({ amount: 9950, reference: inv.internalRef, payerName: investor.investorProfile.fullName }); // $50 short: absorbed
    await activateFunded(inv.id);
    expect(await prisma.ledgerTransaction.count({ where: { type: "shortfall_absorbed", sourceId: inv.id } })).toBe(1);
    expect(kinds((await transactions(investor.user.id)).body.items)).toEqual(["top_up_received in 9950.00", "deposit_received in 40000.00"]);
  });

  it("a deposit the bank reversed is left out", async () => {
    const investor = await createInvestorWithPayoutAccount({ fullName: "Amara Okafor" });
    const { pkg } = await createReturnsPackage();
    const inv = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, principal: "50000.00", status: "pending_funding" });
    const first = await deliverDeposit({ amount: 50000, reference: inv.internalRef, payerName: investor.investorProfile.fullName });
    expect(kinds((await transactions(investor.user.id)).body.items)).toEqual(["deposit_received in 50000.00"]);
    const reversed = await postSignedWebhook(app, buildDepositReversedEvent({ depositId: first.depositId, amount: 50000, reference: inv.internalRef }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(reversed.status).toBe(200);
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_reversed", sourceId: inv.id } })).toBe(1);
    expect((await transactions(investor.user.id)).body.items).toEqual([]);
  });

  it("a deposit an administrator took off shows no more; matched back, it shows again, and the first one standing is the deposit", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const investor = await createInvestorWithPayoutAccount({ fullName: "Amara Okafor" });
    const { pkg } = await createReturnsPackage();
    const inv = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, principal: "50000.00", status: "pending_funding" });
    const first = await deliverDeposit({ amount: 40000, reference: inv.internalRef, payerName: investor.investorProfile.fullName });
    await deliverDeposit({ amount: 9950, reference: inv.internalRef, payerName: investor.investorProfile.fullName });
    expect(kinds((await transactions(investor.user.id)).body.items)).toEqual(["top_up_received in 9950.00", "deposit_received in 40000.00"]);

    const proposed = await request(app).post(`/admin/payments/reconciliations/${first.reconciliation.id}/unmatch`).set(finance.headers).send({ note: "Matched to the wrong investment" });
    expect(proposed.status).toBe(201);
    expect((await approveRequest(admin, proposed.body.approvalRequest.id)).status).toBe(200);
    expect(kinds((await transactions(investor.user.id)).body.items)).toEqual(["deposit_received in 9950.00"]);

    const matched = await request(app).post(`/admin/payments/reconciliations/${first.reconciliation.id}/resolve`).set(finance.headers).send({ investmentId: inv.id });
    expect(matched.status).toBe(201);
    expect((await approveRequest(await createAdminWith(["admin"]), matched.body.approvalRequest.id)).status).toBe(200);
    expect(kinds((await transactions(investor.user.id)).body.items)).toEqual(["top_up_received in 40000.00", "deposit_received in 9950.00"]);
    await expectLedgerConsistent();
  });

  it("a payout shows once paid, and not after the bank returned it", async () => {
    const s = await dueQuarterScenario({ rate: "22" });
    const batch = await approvedBatch(s);
    expect(await sendApproved()).toBe(1);
    expect((await transactions(s.investor.user.id)).body.items).toEqual([]); // sent is not paid
    await payoutSettlement(batch.lines[0].id, "payout.transfer.paid");
    const net = (await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } })).netAmount.toFixed(2);
    expect(kinds((await transactions(s.investor.user.id)).body.items)).toEqual([`payout_paid out ${net}`]);

    await payoutSettlement(batch.lines[0].id, "payout.transfer.failed", { failureReason: "Account closed", eventId: "evt_returned_after_paid" });
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } })).status).not.toBe("paid");
    expect((await transactions(s.investor.user.id)).body.items).toEqual([]);
  });

  it("pages newest first without repeating or skipping, refuses a bad cursor, and never shows another investor's money", async () => {
    const a = await createRealActivatedInvestment({ principal: "50000.00", amount: 50500, fullName: "Amara Okafor" });
    const second = await createReturnsPackage({ name: "Second package" });
    await createRealActivatedInvestment({ principal: "60000.00", existing: { investor: a, pkg: second.pkg, categories: second.categories } });
    await raiseAndApprove(await createAdminWith(["finance_admin"]), await createAdminWith(["admin"]), overpaymentRefundBody(a.investment.id));
    await sendApprovedRefunds();

    const all = (await transactions(a.user.id)).body.items as Txn[];
    expect(all).toHaveLength(3);
    const times = all.map((i) => Date.parse(i.at));
    expect([...times].sort((x, y) => y - x)).toEqual(times);

    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res = await transactions(a.user.id, { limit: "1", ...(before ? { before } : {}) });
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((i: Txn) => i.id));
      before = res.body.nextCursor ?? undefined;
      if (!before) break;
    }
    expect(seen).toEqual(all.map((i) => i.id));
    expect((await transactions(a.user.id, { limit: "0" })).status).toBe(422);
    expect((await transactions(a.user.id, { limit: "51" })).status).toBe(422);
    expect((await transactions(a.user.id, { before: "garbage" })).status).toBe(422);

    const other = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    expect((await transactions(other.user.id)).body).toEqual({ items: [], nextCursor: null });
    const first = await transactions(a.user.id, { limit: "1" });
    expect((await transactions(other.user.id, { before: first.body.nextCursor })).body.items).toEqual([]);
  });

  it("is for investors only", async () => {
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).get("/portfolio/transactions").set(admin.headers)).status).toBe(403);
    expect((await request(app).get("/portfolio/transactions")).status).toBe(401);
  });
});

describe("GET /tickets/summary", () => {
  const ticket = (investorId: string, status: "open" | "awaiting_investor" | "awaiting_admin" | "resolved" | "closed") => {
    const now = new Date();
    return prisma.supportTicket.create({ data: { investorId, issueType: "general", subject: `A ${status} ticket`, status, lastMessageAt: now, lastSenderKind: "investor", createdAt: now, updatedAt: now } });
  };

  it("counts the caller's own tickets by state, closed ones left out", async () => {
    const me = await createApprovedInvestor({ fullName: "Amara Okafor" });
    const them = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    for (const status of ["open", "open", "awaiting_investor", "awaiting_admin", "awaiting_admin", "awaiting_admin", "resolved", "closed", "closed"] as const) await ticket(me.investorProfile.id, status);
    for (const status of ["open", "resolved", "resolved"] as const) await ticket(them.investorProfile.id, status);

    const res = await request(app).get("/tickets/summary").set(as(me.user.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ open: 2, awaitingInvestor: 1, awaitingAdmin: 3, resolved: 1 });
    expect((await request(app).get("/tickets/summary").set(as(them.user.id))).body).toEqual({ open: 1, awaitingInvestor: 0, awaitingAdmin: 0, resolved: 2 });
    const none = await createApprovedInvestor({ fullName: "Chidi Eze" });
    expect((await request(app).get("/tickets/summary").set(as(none.user.id))).body).toEqual({ open: 0, awaitingInvestor: 0, awaitingAdmin: 0, resolved: 0 });
  });

  it("is for investors only", async () => {
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).get("/tickets/summary").set(admin.headers)).status).toBe(403);
    expect((await request(app).get("/tickets/summary")).status).toBe(401);
  });
});
