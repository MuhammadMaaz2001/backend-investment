import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { env } from "../../src/config/env";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import {
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  investmentRefundBody,
  raiseAndApprove,
  raiseRefund,
  sendApprovedRefunds,
  type TestAdmin,
} from "../factories/refunds";
import { activateFunded, createActiveInvestment, createInvestorWithKyc, createWaitingInvestment, followLink, listSize } from "../factories/dashboard";

// The admin dashboard: only what each role can act on; every work-queue count equal to the list its link
// opens; every AUM figure equal to the ledger balance it says it comes from.

const get = (admin: TestAdmin) => request(app).get("/admin/dashboard").set(admin.headers);
const keys = (body: { workQueue: { key: string }[] }) => body.workQueue.map((i) => i.key);
const countOf = (body: { workQueue: { key: string; count: number }[] }, key: string) => body.workQueue.find((i) => i.key === key)!.count;

const PAYMENTS_ITEMS = [
  "deposits_needing_review",
  "funding_shortfalls",
  "awaiting_funds_over_threshold",
  "pooled_investments_unassigned",
  "payments_declared_not_received",
  "refunds_needing_attention",
  "stuck_records",
  "reverse_reconciliation_open",
  "active_investments_bank_not_validated",
  "payout_batches_awaiting_approval",
  "payout_lines_held",
  "payouts_failed_or_returned",
  "investments_waiting_for_profit_period",
  "profit_periods_due",
  "maturing_notice_not_sent",
  "matured_awaiting_settlement",
  "maturity_requests_awaiting_plan",
  "reinvestments_ready_to_fund",
  "early_exits_awaiting_decision",
  "withdrawals_needing_attention",
  "manual_payments_to_record",
  "manual_records_awaiting_confirmation",
];

describe("GET /admin/dashboard: who sees what", () => {
  it("each role gets only the items it can act on, and the AUM only where it can read the ledger", async () => {
    const compliance = await createAdminWith(["compliance_admin"]);
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);

    const forCompliance = (await get(compliance)).body;
    expect(keys(forCompliance)).toEqual(["kyc_awaiting_review", "approvals_pending_decision"]);
    expect(forCompliance.aum).toBeNull();

    // Statement batches waiting for approval: only for the roles that approve them (admin, super admin), not the finance admin.
    const forFinance = (await get(finance)).body;
    expect(keys(forFinance)).toEqual(["approvals_pending_decision", ...PAYMENTS_ITEMS]);
    expect(forFinance.aum).not.toBeNull();
    const forAdmin = (await get(admin)).body;
    // The admin role has full compliance access, so it also sees the KYC cases awaiting review.
    expect(keys(forAdmin)).toEqual(["kyc_awaiting_review", "approvals_pending_decision", ...PAYMENTS_ITEMS, "statement_batches_awaiting_approval"]);
    expect(forAdmin.aum).not.toBeNull();

    const forSuper = (await get(superAdmin)).body;
    expect(keys(forSuper)).toEqual(["kyc_awaiting_review", "approvals_pending_decision", ...PAYMENTS_ITEMS, "statement_batches_awaiting_approval"]);
    expect(forSuper.aum).not.toBeNull();

    // An empty platform reads as zeros, not as missing.
    for (const item of forSuper.workQueue) expect(item.count).toBe(0);
    expect(forSuper.aum.capitalLocked.amount).toBe("0.00");
    expect(forSuper.aum.byCategory).toEqual([]);
    expect(forSuper.aum.byPackage).toEqual([]);
    expect(forSuper.aum.reconciled).toBe(true);
  });

  it("refuses an investor, an agent and someone not signed in", async () => {
    const investor = await createInvestorWithKyc("approved");
    const { authHeaderFor } = await import("../helpers/auth");
    expect((await request(app).get("/admin/dashboard").set(authHeaderFor(investor.user.id, { roles: ["investor"] }))).status).toBe(403);
    expect((await request(app).get("/admin/dashboard").set(authHeaderFor(investor.user.id, { roles: ["agent"] }))).status).toBe(403);
    expect((await request(app).get("/admin/dashboard")).status).toBe(401);
  });

  it("a finance admin never sees the KYC count even when cases are waiting, and a compliance admin never sees payments", async () => {
    await createInvestorWithKyc("submitted");
    await createUnmatchedDeposit();
    const finance = await createAdminWith(["finance_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);

    const forFinance = (await get(finance)).body;
    expect(keys(forFinance)).not.toContain("kyc_awaiting_review");
    expect(countOf(forFinance, "deposits_needing_review")).toBe(1);

    const forCompliance = (await get(compliance)).body;
    expect(countOf(forCompliance, "kyc_awaiting_review")).toBe(1);
    expect(JSON.stringify(forCompliance)).not.toContain("deposits_needing_review");
  });
});

describe("every work-queue count equals the list its link opens", () => {
  it("with something in each queue, each count is exactly the filtered list's size", async () => {
    // KYC: two awaiting review (pending and under review), two that are not.
    await createInvestorWithKyc("submitted");
    await createInvestorWithKyc("under_review");
    await createInvestorWithKyc("approved");
    await createInvestorWithKyc("more_info_requested");

    // Two deposits nobody could place.
    await createUnmatchedDeposit({ amount: 1000 });
    await createUnmatchedDeposit({ amount: 2000 });

    // One funding shortfall (a payment short by far more than the absorb limit).
    await createFundedInvestment({ principal: "50000.00", amount: 40000 });

    // Awaiting funds: one signed 8 days ago (over the threshold), one 3 days ago that says it has paid.
    await createWaitingInvestment({ daysAgo: 8 });
    await createWaitingInvestment({ daysAgo: 3, declared: true });

    // A failed refund.
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const refunded = await createFundedInvestment({ principal: "30000.00" });
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(refunded.investment.id));
    fakeAirwallex.failNext("definitive");
    await sendApprovedRefunds();
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("failed");

    // A stuck webhook event and an open difference with Airwallex.
    await prisma.airwallexWebhookEvent.create({
      data: { eventId: "evt_dash_stuck", eventName: "deposit.settled", signatureValid: true, payload: {}, outcome: "received", receivedAt: new Date(Date.now() - 30 * 60_000) },
    });
    await prisma.reverseReconciliationFinding.create({
      data: { kind: "deposit_missing_here", airwallexId: "dep_dash_finding", ourStatus: null, airwallexStatus: "SETTLED", detail: { summary: "x" }, firstFoundAt: new Date(), lastSeenAt: new Date() },
    });

    // An active investment whose investor's bank details the bank refused.
    const active = await createActiveInvestment({ principal: "60000.00" });
    await prisma.investingAccount.updateMany({ where: { investorId: active.investorProfile.id }, data: { validationStatus: "refused" } });
    // …and one whose investor has a validated account, which must not count.
    await createActiveInvestment({ principal: "70000.00" });

    const superAdmin = await createAdminWith(["super_admin"]);
    const dashboard = (await get(superAdmin)).body;

    const expected: Record<string, number> = {
      kyc_awaiting_review: 2,
      deposits_needing_review: 2,
      funding_shortfalls: 1,
      awaiting_funds_over_threshold: 1,
      payments_declared_not_received: 1,
      refunds_needing_attention: 1,
      stuck_records: 1,
      reverse_reconciliation_open: 1,
      active_investments_bank_not_validated: 1,
    };
    for (const [key, count] of Object.entries(expected)) expect(countOf(dashboard, key), key).toBe(count);

    for (const item of dashboard.workQueue as { key: string; count: number; link: { path: string; query: Record<string, string> } }[]) {
      const res = await followLink(superAdmin, item.link);
      expect(res.status, `${item.key}: ${item.link.path}`).toBe(200);
      expect(listSize(res.body), `${item.key} is the size of ${item.link.path}`).toBe(item.count);
    }

    // The breakdowns add up to their counts.
    const stuck = dashboard.workQueue.find((i: { key: string }) => i.key === "stuck_records");
    expect(Object.values(stuck.breakdown as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(stuck.count);
    const reverse = dashboard.workQueue.find((i: { key: string }) => i.key === "reverse_reconciliation_open");
    expect(reverse.breakdown).toEqual({ deposit_missing_here: 1 });
  });

  it("the awaiting-funds item counts only investments signed MORE than seven days ago", async () => {
    await createWaitingInvestment({ daysAgo: 6 });
    await createWaitingInvestment({ daysAgo: 8 });
    await createWaitingInvestment({ daysAgo: 30 });
    const superAdmin = await createAdminWith(["super_admin"]);
    const body = (await get(superAdmin)).body;
    expect(countOf(body, "awaiting_funds_over_threshold")).toBe(2);

    const list = await request(app).get("/admin/investments").query({ status: "pending_funding", waitingOverDays: "7" }).set(superAdmin.headers);
    expect(list.body.total).toBe(2);
    expect(list.body.investments.every((i: { daysWaiting: number }) => i.daysWaiting >= 7)).toBe(true);
    // A different status in the same query narrows to nothing, never widens.
    const none = await request(app).get("/admin/investments").query({ status: "active", waitingOverDays: "7" }).set(superAdmin.headers);
    expect(none.body.total).toBe(0);
  });

  it("an investment with no payout account linked counts as not validated, one with a validated account does not", async () => {
    const withAccount = await createActiveInvestment({ principal: "50000.00" });
    const without = await createActiveInvestment({ principal: "55000.00" });
    await prisma.investment.update({ where: { id: without.investment.id }, data: { investingAccountId: null } });
    const superAdmin = await createAdminWith(["super_admin"]);

    const list = await request(app).get("/admin/investments").query({ status: "active", bankNotValidated: "true" }).set(superAdmin.headers);
    expect(list.body.investments.map((i: { id: string }) => i.id)).toEqual([without.investment.id]);
    expect(countOf((await get(superAdmin)).body, "active_investments_bank_not_validated")).toBe(1);
    expect(withAccount.investment.id).not.toBe(without.investment.id);
  });
});

describe("the new list filters narrow, never widen", () => {
  it("awaitingReview and needsReview combine with a status as an intersection", async () => {
    await createInvestorWithKyc("submitted");
    await createInvestorWithKyc("under_review");
    await createInvestorWithKyc("approved");
    await createUnmatchedDeposit({ amount: 1500 });
    const superAdmin = await createAdminWith(["super_admin"]);

    const queue = (query: Record<string, string>) => request(app).get("/admin/compliance/queue").query(query).set(superAdmin.headers);
    expect((await queue({ awaitingReview: "true" })).body.total).toBe(2);
    expect((await queue({ awaitingReview: "true", status: "pending" })).body.total).toBe(1);
    expect((await queue({ awaitingReview: "true", status: "under_review" })).body.total).toBe(1);
    expect((await queue({ awaitingReview: "true", status: "approved" })).body.total).toBe(0); // approved is not awaiting review
    expect((await queue({ status: "approved" })).body.total).toBe(1);
    expect((await queue({})).body.total).toBe(3); // without the flag: the whole queue, as before

    const recs = (query: Record<string, string>) => request(app).get("/admin/payments/reconciliations").query(query).set(superAdmin.headers);
    expect((await recs({ needsReview: "true" })).body.total).toBe(1);
    expect((await recs({ needsReview: "true", status: "exception" })).body.total).toBe(1);
    expect((await recs({ needsReview: "true", status: "matched" })).body.total).toBe(0);
    expect((await recs({})).body.total).toBe(1);

    // Only the literal "true" is accepted.
    expect((await queue({ awaitingReview: "false" })).status).toBe(422);
    expect((await recs({ needsReview: "yes" })).status).toBe(422);
  });
});

describe("approvals waiting for the viewer", () => {
  it("is exactly the Approval Center's pending list for that viewer: not their own, nothing they cannot decide, everything for the super admin", async () => {
    // Two funded investments, each with an activation approval raised by the system.
    await createFundedInvestment({ principal: "50000.00" });
    await createFundedInvestment({ principal: "52000.00" });
    // A refund raised by a finance admin: waits for an admin or super admin to approve.
    const other = await createFundedInvestment({ principal: "54000.00" });
    const finance = await createAdminWith(["finance_admin"]);
    expect((await raiseRefund(finance, investmentRefundBody(other.investment.id))).status).toBe(201);

    const admin = await createAdminWith(["admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);

    for (const who of [admin, finance, compliance, superAdmin]) {
      const dashboardCount = countOf((await get(who)).body, "approvals_pending_decision");
      const list = await request(app).get("/admin/approvals").set(who.headers);
      expect(dashboardCount).toBe(list.body.approvalRequests.length);
    }
    // The admin can decide the activations and the refund; the finance admin the activations only if its
    // roles say so - whatever it is, it matches the list above. A compliance admin has none.
    expect(countOf((await get(admin)).body, "approvals_pending_decision")).toBeGreaterThanOrEqual(3);
    expect(countOf((await get(compliance)).body, "approvals_pending_decision")).toBe(0);
    // The refund's maker never counts their own request.
    const financeList = (await request(app).get("/admin/approvals").set(finance.headers)).body.approvalRequests as { entityType: string }[];
    expect(financeList.some((r) => r.entityType === "refund")).toBe(false);
  });
});

describe("assets under management come from ledger balances", () => {
  it("every figure equals the balance of the accounts it names, and the packages add up to the locked total", async () => {
    const first = await createActiveInvestment({ principal: "50000.00", fullName: "First Investor" });
    const second = await createActiveInvestment({ principal: "75000.00", fullName: "Second Investor" });
    // A second investment for the first investor, in a different package.
    const third = await createFundedInvestment({ principal: "25000.00", fullName: "Third Investor" });
    await activateFunded(third.investment.id);
    // Money held aside: a deposit nobody could place.
    await createUnmatchedDeposit({ amount: 4321.09 });
    // A funded but not yet active investment adds nothing to AUM.
    await createFundedInvestment({ principal: "99000.00" });

    const finance = await createAdminWith(["finance_admin"]);
    const { aum } = (await get(finance)).body;

    const lockedOf = async (investorId: string) => (await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "locked_principal" })).balance;
    const expectedLocked = (await lockedOf(first.investorProfile.id)).plus(await lockedOf(second.investorProfile.id)).plus(await lockedOf(third.investorProfile.id));
    expect(expectedLocked.toFixed(2)).toBe("150000.00");
    expect(aum.capitalLocked.amount).toBe(expectedLocked.toFixed(2));
    expect(aum.capitalLocked.source).toMatchObject({ ledgerAccountType: "locked_principal", ownerType: "investor", accountCount: 3 });

    // Straight from the ledger table, independent of the helpers above.
    const rawLocked = await prisma.ledgerAccount.aggregate({ where: { accountType: "locked_principal" }, _sum: { balance: true } });
    expect(aum.capitalLocked.amount).toBe(rawLocked._sum.balance!.toFixed(2));
    const rawDeployed = await prisma.ledgerAccount.aggregate({ where: { accountType: "category_allocation" }, _sum: { balance: true } });
    expect(aum.capitalDeployed.amount).toBe(rawDeployed._sum.balance!.toFixed(2));
    expect(aum.capitalDeployed.source).toMatchObject({ ledgerAccountType: "category_allocation", ownerType: "category" });
    expect(aum.reconciled).toBe(true);
    expect(aum.difference).toBe("0.00");

    // By category: each is that category's own account, and together they are the deployed total.
    expect(aum.byCategory).toHaveLength(3);
    let categoryTotal = new Prisma.Decimal(0);
    for (const row of aum.byCategory as { categoryId: string; amount: string; ledgerAccountId: string }[]) {
      const account = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: row.ledgerAccountId } });
      expect(account.accountType).toBe("category_allocation");
      expect(account.ownerId).toBe(row.categoryId);
      expect(row.amount).toBe(account.balance.toFixed(2));
      categoryTotal = categoryTotal.plus(account.balance);
    }
    expect(categoryTotal.toFixed(2)).toBe(aum.capitalDeployed.amount);

    // By package: the postings behind each package's locked principal, and nothing left over.
    expect(aum.byPackage.map((p: { amount: string }) => p.amount)).toEqual(["75000.00", "50000.00", "25000.00"]);
    for (const row of aum.byPackage as { packageId: string; amount: string }[]) {
      const posted = await prisma.$queryRaw<{ total: Prisma.Decimal }[]>`
        SELECT COALESCE(SUM(CASE WHEN lp.direction = 'credit' THEN lp.amount ELSE -lp.amount END), 0) AS total
        FROM ledger_postings lp
        JOIN ledger_accounts la ON la.id = lp.account_id AND la.account_type = 'locked_principal'
        JOIN ledger_transactions lt ON lt.id = lp.transaction_id AND lt.source_type = 'investment'
        JOIN investments i ON i.id = lt.source_id
        WHERE i.package_id = ${row.packageId}::uuid`;
      expect(new Prisma.Decimal(posted[0].total).toFixed(2)).toBe(row.amount);
    }
    const packageTotal = (aum.byPackage as { amount: string }[]).reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
    expect(packageTotal.plus(aum.unattributed).toFixed(2)).toBe(aum.capitalLocked.amount);
    expect(aum.unattributed).toBe("0.00");

    // Suspense is the platform's own account.
    const suspense = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" });
    expect(aum.moneyInSuspense.amount).toBe(suspense.balance.toFixed(2));
    expect(aum.moneyInSuspense.amount).toBe("4321.09");
    expect(aum.moneyInSuspense.ledgerAccountId).toBe(suspense.accountId);
    expect(aum.moneyInSuspense.source).toMatchObject({ ledgerAccountType: "suspense", ownerType: "platform" });

    // Counts: three active investments, three investors (the unactivated ones do not count).
    expect(aum.activeInvestments).toBe(3);
    expect(aum.activeInvestors).toBe(3);
    await expectLedgerConsistent();
  });

  it("the figures come from the ledger, not the investment rows: changing a row's principal moves nothing", async () => {
    const active = await createActiveInvestment({ principal: "50000.00" });
    await prisma.investment.update({ where: { id: active.investment.id }, data: { principal: "1.00" } });
    const finance = await createAdminWith(["finance_admin"]);
    const { aum } = (await get(finance)).body;
    expect(aum.capitalLocked.amount).toBe("50000.00");
    expect(aum.byPackage[0].amount).toBe("50000.00");
  });

  it("a bank-returned refund and a refund that completed: only the returned one needs attention, and only until it is raised again", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    // Completed: never counted.
    const completedInvestment = await createFundedInvestment({ principal: "30000.00" });
    const done = await raiseAndApprove(maker, checker, investmentRefundBody(completedInvestment.investment.id));
    await sendApprovedRefunds();
    const doneTransfer = fakeAirwallex.transfers[0];
    await postSignedWebhook(app, buildTransferEvent("payout.transfer.paid", { transferId: doneTransfer.id, requestId: doneTransfer.requestId! }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: done.refundId } })).status).toBe("completed");

    // Returned after paid: counted until a new refund is raised for it.
    const returnedInvestment = await createFundedInvestment({ principal: "40000.00" });
    const gone = await raiseAndApprove(maker, checker, investmentRefundBody(returnedInvestment.investment.id));
    await sendApprovedRefunds();
    const transfer = fakeAirwallex.transfers[1];
    const deliver = (name: string) => postSignedWebhook(app, buildTransferEvent(name, { transferId: transfer.id, requestId: transfer.requestId!, failureReason: "Account closed" }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    await deliver("payout.transfer.paid");
    await deliver("payout.transfer.failed");
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: gone.refundId } })).status).toBe("returned");

    const superAdmin = await createAdminWith(["super_admin"]);
    let body = (await get(superAdmin)).body;
    expect(countOf(body, "refunds_needing_attention")).toBe(1);
    const list = await followLink(superAdmin, body.workQueue.find((i: { key: string }) => i.key === "refunds_needing_attention").link);
    expect(list.body.refunds.map((r: { id: string }) => r.id)).toEqual([gone.refundId]);

    // Raised again: no longer needs attention.
    expect((await raiseRefund(maker, investmentRefundBody(returnedInvestment.investment.id))).status).toBe(201);
    body = (await get(superAdmin)).body;
    expect(countOf(body, "refunds_needing_attention")).toBe(0);
    expect((await request(app).get("/admin/refunds").query({ needsAttention: "true" }).set(superAdmin.headers)).body.total).toBe(0);
  });
});

describe("no full account number leaves the dashboard", () => {
  it("neither the dashboard nor the lists it links to carry an account number or IBAN", async () => {
    const active = await createActiveInvestment({ principal: "50000.00" });
    await prisma.investingAccount.updateMany({ where: { investorId: active.investorProfile.id }, data: { validationStatus: "not_validated" } });
    const funded = await createFundedInvestment({ principal: "20000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    fakeAirwallex.failNext("definitive");
    await sendApprovedRefunds();

    const superAdmin = await createAdminWith(["super_admin"]);
    const body = (await get(superAdmin)).body;
    const everything = [JSON.stringify(body)];
    for (const item of body.workQueue) everything.push(JSON.stringify((await followLink(superAdmin, item.link)).body));
    const text = everything.join("\n");
    expect(text).not.toContain("GB29NWBK60161331926819");
    expect(text).not.toMatch(/GB29NWBK6016/);
  });
});
