import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";
import { getAccountBalance, recomputeAccountBalanceFromPostings } from "../../src/ledger/accounts";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { sentEmails } from "../helpers/mailer";
import { raiseApprovalRequestInTx } from "../../src/approvals/service";

// The generic POST /admin/approvals refuses an action that has not opted in, and investment:activate has not, so these two guards raise it
// the way its own module does: inside a transaction, straight through the service.
async function raiseActivationDirectly(makerId: string, roles: string[], investmentId: string) {
  const { dto } = await prisma.$transaction((tx) => raiseApprovalRequestInTx(tx, makerId, roles, { entityType: "investment", action: "activate", entityId: investmentId, requestedAmount: "50000.00" }, {}));
  return { status: 201, body: { approvalRequest: { id: dto.id as string } } };
}
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";

// Slice 3, 6.9 "Investment activation" — the real end-to-end path (commit -> sign -> funds
// received -> approval raised -> a different admin approves -> active), plus dedicated tests
// for rounding, dates, the premium flag, concurrency and atomicity-on-failure. See CLAUDE.md's
// activation entry for the full design writeup.

function headersFor(userId: string, roles: string[]) {
  return authHeaderFor(userId, { roles });
}

async function recordFundsReceived(investmentId: string, amount: string, callerId: string, callerRoles: string[]) {
  return request(app)
    .post(`/investments/${investmentId}/dev/funds-received`)
    .set(headersFor(callerId, callerRoles))
    .send({ amountReceived: amount });
}

async function approve(requestId: string, checkerId: string, checkerRoles: string[]) {
  return request(app)
    .post(`/admin/approvals/${requestId}/approve`)
    .set(headersFor(checkerId, checkerRoles))
    .send({});
}

async function assertBalanceMatchesPostings(key: { ownerType: "investor" | "category"; ownerId: string; accountType: string }) {
  const { accountId, balance } = await getAccountBalance(key as never);
  if (!accountId) return; // never posted to — nothing to reconcile
  const recomputed = await recomputeAccountBalanceFromPostings(accountId);
  expect(balance.equals(recomputed)).toBe(true);
}

describe("Investment activation — full end-to-end demo", () => {
  it("commit -> sign -> funds received -> approval raised -> a different admin approves -> active, every posting matches MoneyFlow §3", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });

    const worker = createNotificationWorker();
    try {
      // 1. Commit
      const commitRes = await request(app)
        .post("/investments")
        .set(headersFor(user.id, ["investor"]))
        .send({
          packageId: pkg.package.id,
          principal: "200000.00",
          payoutFrequency: "yearly",
          professionalDeclarationAccepted: true,
          disclaimerAccepted: true,
        });
      expect(commitRes.status).toBe(201);
      const investmentId = commitRes.body.investment.id as string;

      // 2. Sign — bypassed via a direct status transition (esign's own signing flow has its
      // own dedicated coverage in tests/esign/*; what matters here is the LIFECYCLE, not
      // re-proving e-sign) — mirrors exactly what a completed envelope does to investments.status.
      await prisma.investment.update({ where: { id: investmentId }, data: { status: "docs_signed" } });

      // 3. Funding instructions (real HTTP call) -> pending_funding
      const fundingRes = await request(app)
        .get(`/investments/${investmentId}/funding-instructions`)
        .set(headersFor(user.id, ["investor"]));
      expect(fundingRes.status).toBe(200);
      const reference = fundingRes.body.reference as string;

      // 4. Funds received (dev simulator) -> funding_received -> deposit_received posted ->
      //    approval raised -> pending_approval
      const fundsRes = await recordFundsReceived(investmentId, "200000.00", financeAdmin.id, ["finance_admin"]);
      expect(fundsRes.status).toBe(200);
      expect(fundsRes.body.investment.status).toBe("pending_approval");
      expect(fundsRes.body.amountDiffersFromCommitted).toBe(false);
      const requestId = fundsRes.body.approvalRequest.id as string;

      const depositTx = await prisma.ledgerTransaction.findFirst({
        where: { type: "deposit_received", sourceType: "investment", sourceId: investmentId },
        include: { postings: true },
      });
      expect(depositTx).not.toBeNull();
      expect(depositTx!.postings).toHaveLength(2);
      const depositDebit = depositTx!.postings.find((p) => p.direction === "debit")!;
      const depositCredit = depositTx!.postings.find((p) => p.direction === "credit")!;
      expect(depositDebit.amount.toFixed(2)).toBe("200000.00");
      expect(depositCredit.amount.toFixed(2)).toBe("200000.00");

      await assertBalanceMatchesPostings({ ownerType: "investor", ownerId: investorProfile.id, accountType: "pending_deposit" });
      await assertBalanceMatchesPostings({ ownerType: "investor", ownerId: investorProfile.id, accountType: "principal" });

      // 5. A DIFFERENT admin approves -> activation runs
      const approveRes = await approve(requestId, checker.id, ["admin"]);
      expect(approveRes.status).toBe(200);
      expect(approveRes.body.approvalRequest.status).toBe("approved");

      const activated = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
      expect(activated.status).toBe("active");
      expect(activated.startDate).not.toBeNull();
      expect(activated.maturityDate).not.toBeNull();
      expect(activated.lockInEnd?.toISOString()).toBe(activated.maturityDate?.toISOString());

      // MoneyFlow §3 — one transaction, two balanced pairs.
      const activationTx = await prisma.ledgerTransaction.findFirst({
        where: { type: "investment_activation", sourceType: "investment", sourceId: investmentId },
        include: { postings: true },
      });
      expect(activationTx).not.toBeNull();
      expect(activationTx!.postings).toHaveLength(4);
      // The ledger names who raised the activation and who approved it; the deposit before it was no one's decision.
      expect(activationTx!.maker).toBe(financeAdmin.id);
      expect(activationTx!.checker).toBe(checker.id);
      expect(depositTx!.maker).toBeNull();
      expect(depositTx!.checker).toBeNull();
      const totalDebits = activationTx!.postings
        .filter((p) => p.direction === "debit")
        .reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
      const totalCredits = activationTx!.postings
        .filter((p) => p.direction === "credit")
        .reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
      expect(totalDebits.equals(totalCredits)).toBe(true);
      expect(totalDebits.toFixed(2)).toBe("400000.00"); // 200000 category + 200000 principal

      const categoryBalance = await getAccountBalance({
        ownerType: "category",
        ownerId: category.id,
        accountType: "category_allocation",
      });
      expect(categoryBalance.balance.toFixed(2)).toBe("200000.00");

      const lockedPrincipal = await getAccountBalance({
        ownerType: "investor",
        ownerId: investorProfile.id,
        accountType: "locked_principal",
      });
      expect(lockedPrincipal.balance.toFixed(2)).toBe("200000.00");

      const principalBalance = await getAccountBalance({
        ownerType: "investor",
        ownerId: investorProfile.id,
        accountType: "principal",
      });
      expect(principalBalance.balance.toFixed(2)).toBe("0.00"); // debited back to 0 by activation

      const pendingDeposit = await getAccountBalance({
        ownerType: "investor",
        ownerId: investorProfile.id,
        accountType: "pending_deposit",
      });
      expect(pendingDeposit.balance.toFixed(2)).toBe("0.00");

      for (const key of [
        { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "pending_deposit" },
        { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "principal" },
        { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "locked_principal" },
        { ownerType: "category" as const, ownerId: category.id, accountType: "category_allocation" },
      ]) {
        await assertBalanceMatchesPostings(key);
      }

      // Allocation snapshot
      const allocations = await prisma.investmentAllocation.findMany({ where: { investmentId } });
      expect(allocations).toHaveLength(1);
      expect(allocations[0].categoryId).toBe(category.id);
      expect(allocations[0].weight.toFixed(4)).toBe("1.0000");

      // Reference stayed consistent throughout.
      expect(activated.internalRef).toBe(reference);

      // Investor notification: the bell, complete as written, carrying no amount and no personal data; and (October 26) an update
      // email naming only their own investment's reference.
      const notification = await prisma.notification.findFirstOrThrow({ where: { userId: user.id, type: "investment.activated", channel: "in_app" }, orderBy: { createdAt: "desc" } });
      expect(notification.status).toBe("sent");
      expect(notification.payload).toEqual({ investmentId });
      await vi.waitFor(() => expect(sentEmails.some((e) => e.to === user.email && e.subject === "Your investment is now active")).toBe(true), { timeout: 8000 });
      const email = sentEmails.find((e) => e.to === user.email && e.subject === "Your investment is now active")!;
      expect(email.body).toContain(reference);
      expect(email.body).not.toMatch(/50,?000/);
    } finally {
      await worker.close();
    }
  });
});

describe("Investment activation — rounding (category allocations always sum exactly to principal)", () => {
  it("three roughly-equal-thirds weights", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });

    const categories = await Promise.all([createCategory(), createCategory(), createCategory()]);
    const pkg = await createPublishedPackageWithAllocations({
      allocations: categories.map((c) => ({ categoryId: c.id, weight: "0.3333" })),
    });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "100000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "100000.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["super_admin"]);
    expect(approveRes.status).toBe(200);

    let sum = new Prisma.Decimal(0);
    for (const c of categories) {
      const balance = await getAccountBalance({ ownerType: "category", ownerId: c.id, accountType: "category_allocation" });
      sum = sum.plus(balance.balance);
    }
    expect(sum.toFixed(2)).toBe("100000.00");

    const allocations = await prisma.investmentAllocation.findMany({ where: { investmentId: investment.id } });
    expect(allocations).toHaveLength(3);
  });

  it("five uneven weights", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });

    const weights = ["0.1000", "0.1500", "0.2000", "0.2500", "0.3000"];
    const categories = await Promise.all(weights.map(() => createCategory()));
    const pkg = await createPublishedPackageWithAllocations({
      allocations: categories.map((c, i) => ({ categoryId: c.id, weight: weights[i] })),
    });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "123456.78",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "123456.78", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["super_admin"]);
    expect(approveRes.status).toBe(200);

    let sum = new Prisma.Decimal(0);
    for (const c of categories) {
      const balance = await getAccountBalance({ ownerType: "category", ownerId: c.id, accountType: "category_allocation" });
      sum = sum.plus(balance.balance);
    }
    expect(sum.toFixed(2)).toBe("123456.78");

    const lockedPrincipal = await getAccountBalance({
      ownerType: "investor",
      ownerId: investorProfile.id,
      accountType: "locked_principal",
    });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("123456.78");
  });
});

describe("Investment activation — dates", () => {
  function todayUtcIsoDate(): string {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  }

  it("fixed-tenure package: maturity/lock-in are start date + the package's own tenureYears", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id, tenureYears: 3 });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "50000.00", financeAdmin.id, ["finance_admin"]);
    await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);

    const activated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    const expectedStart = todayUtcIsoDate();
    expect(activated.startDate!.toISOString()).toBe(expectedStart);
    const expectedMaturity = new Date(expectedStart);
    expectedMaturity.setUTCFullYear(expectedMaturity.getUTCFullYear() + 3);
    expect(activated.maturityDate!.toISOString()).toBe(expectedMaturity.toISOString());
    expect(activated.lockInEnd!.toISOString()).toBe(expectedMaturity.toISOString());
  });

  it("dynamic (MAF) package: maturity uses the investor's CHOSEN tenure, not the package's (null) tenureYears", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id, isDynamic: true });
    expect(pkg.package.tenureYears).toBeNull();

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      chosenTenureYears: 4,
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "50000.00", financeAdmin.id, ["finance_admin"]);
    await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);

    const activated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    const expectedStart = todayUtcIsoDate();
    const expectedMaturity = new Date(expectedStart);
    expectedMaturity.setUTCFullYear(expectedMaturity.getUTCFullYear() + 4);
    expect(activated.maturityDate!.toISOString()).toBe(expectedMaturity.toISOString());
  });
});

describe("Investment activation — premium investor flag ($1,000,000 threshold)", () => {
  async function activateWithPrincipal(principal: string) {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal,
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, principal, financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    return prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } });
  }

  it("exactly $1,000,000 sets isPremium", async () => {
    const investor = await activateWithPrincipal("1000000.00");
    expect(investor.isPremium).toBe(true);
    expect(investor.premiumReason).toContain("1,000,000");
  });

  it("just below $1,000,000 does NOT set isPremium", async () => {
    const investor = await activateWithPrincipal("999999.99");
    expect(investor.isPremium).toBe(false);
    expect(investor.premiumReason).toBeNull();
  });

  it("well above $1,000,000 sets isPremium", async () => {
    const investor = await activateWithPrincipal("2500000.00");
    expect(investor.isPremium).toBe(true);
  });
});

describe("Investment activation — correctness guards", () => {
  it("activating an investment that never received funds is refused (no ledger transaction, no status change)", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: raiser } = await createAdmin({ roles: ["admin"] });
    const { user: checker } = await createAdmin({ roles: ["super_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    // Never went through recordFundsReceived — still "draft".
    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      status: "draft",
    });

    // Bypass the normal path and manually raise the activation request against this
    // never-funded investment, to prove the guard lives in execute() itself, not merely in
    // "funds-received is the only thing that ever raises it".
    const raiseRes = await raiseActivationDirectly(raiser.id, ["admin"], investment.id);
    expect(raiseRes.status).toBe(201);

    const approveRes = await approve(raiseRes.body.approvalRequest.id, checker.id, ["super_admin"]);
    expect(approveRes.status).toBe(409);

    const untouched = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(untouched.status).toBe("draft");
    expect(untouched.startDate).toBeNull();

    const activationTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "investment_activation", sourceType: "investment", sourceId: investment.id },
    });
    expect(activationTx).toBeNull();

    // The request itself is left pending (not approved) — the checker can retry once whatever
    // was wrong is fixed.
    const stillPending = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raiseRes.body.approvalRequest.id } });
    expect(stillPending.status).toBe("pending");
  });

  it("activating an already-active investment is refused, and doesn't double-post", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checkerA } = await createAdmin({ roles: ["admin"] });
    const { user: checkerB } = await createAdmin({ roles: ["super_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "50000.00", financeAdmin.id, ["finance_admin"]);
    const firstApprove = await approve(fundsRes.body.approvalRequest.id, checkerA.id, ["admin"]);
    expect(firstApprove.status).toBe(200);

    // Manually raise a SECOND activation request against the now-active investment.
    const raiseRes = await raiseActivationDirectly(financeAdmin.id, ["finance_admin"], investment.id);
    expect(raiseRes.status).toBe(201);

    const secondApprove = await approve(raiseRes.body.approvalRequest.id, checkerB.id, ["super_admin"]);
    expect(secondApprove.status).toBe(409);

    const activationTxCount = await prisma.ledgerTransaction.count({
      where: { type: "investment_activation", sourceType: "investment", sourceId: investment.id },
    });
    expect(activationTxCount).toBe(1);

    const lockedPrincipal = await getAccountBalance({
      ownerType: "investor",
      ownerId: investorProfile.id,
      accountType: "locked_principal",
    });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("50000.00"); // not doubled
  });

  it("a failure partway through activation leaves nothing behind — no postings, no status change, no dates", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    // A published package with an allocation, then the allocation is deleted directly —
    // activateInvestment's own "no category allocations" guard fires mid-execute(), inside
    // the transaction, after the ledger deposit has already succeeded at the funds-received
    // step but before ANY activation-side write happens.
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    await prisma.packageAllocation.deleteMany({ where: { packageId: pkg.package.id } });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "50000.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200); // funds-received itself doesn't touch allocations

    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(409);

    const untouched = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(untouched.status).toBe("pending_approval"); // unchanged by the failed activation attempt
    expect(untouched.startDate).toBeNull();
    expect(untouched.maturityDate).toBeNull();

    const activationTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "investment_activation", sourceType: "investment", sourceId: investment.id },
    });
    expect(activationTx).toBeNull();

    const allocations = await prisma.investmentAllocation.findMany({ where: { investmentId: investment.id } });
    expect(allocations).toHaveLength(0);

    // The approval decision itself was rolled back too — not left as a phantom "approved but
    // not executed" decision.
    const decisions = await prisma.approvalDecision.findMany({ where: { approvalRequestId: fundsRes.body.approvalRequest.id } });
    expect(decisions).toHaveLength(0);
  });
});

describe("Investment activation — concurrency", () => {
  it("two different admins racing to approve the same activation request: activates exactly once, posts exactly once", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checkerA } = await createAdmin({ roles: ["admin"] });
    const { user: checkerB } = await createAdmin({ roles: ["super_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "75000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "75000.00", financeAdmin.id, ["finance_admin"]);
    const requestId = fundsRes.body.approvalRequest.id as string;

    const [resA, resB] = await Promise.all([
      approve(requestId, checkerA.id, ["admin"]),
      approve(requestId, checkerB.id, ["super_admin"]),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 409]);

    const activated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(activated.status).toBe("active");

    const activationTxCount = await prisma.ledgerTransaction.count({
      where: { type: "investment_activation", sourceType: "investment", sourceId: investment.id },
    });
    expect(activationTxCount).toBe(1);

    const lockedPrincipal = await getAccountBalance({
      ownerType: "investor",
      ownerId: investorProfile.id,
      accountType: "locked_principal",
    });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("75000.00");

    const categoryBalance = await getAccountBalance({
      ownerType: "category",
      ownerId: category.id,
      accountType: "category_allocation",
    });
    expect(categoryBalance.balance.toFixed(2)).toBe("75000.00");
  });
});

describe("Investment activation — funds-received dev endpoint", () => {
  it("is refused outside pending_funding", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      status: "draft",
    });

    const res = await recordFundsReceived(investment.id, "50000.00", financeAdmin.id, ["finance_admin"]);
    expect(res.status).toBe(409);
  });

  it("is refused for a caller without an activation-raiser role, even though they hold an admin role", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: complianceAdmin } = await createAdmin({ roles: ["compliance_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      status: "pending_funding",
    });

    const res = await recordFundsReceived(investment.id, "50000.00", complianceAdmin.id, ["compliance_admin"]);
    expect(res.status).toBe(403);
  });

  it("is blocked for a plain investor (401/403), and requires authentication at all", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      status: "pending_funding",
    });

    const asInvestor = await recordFundsReceived(investment.id, "50000.00", user.id, ["investor"]);
    expect(asInvestor.status).toBe(403);

    const noAuth = await request(app).post(`/investments/${investment.id}/dev/funds-received`).send({ amountReceived: "50000.00" });
    expect(noAuth.status).toBe(401);
  });

  it("records the amount actually received separately, without ever touching the committed/signed principal, and notes the discrepancy on the ledger transaction", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const res = await recordFundsReceived(investment.id, "49975.00", financeAdmin.id, ["finance_admin"]);
    expect(res.status).toBe(200);
    expect(res.body.amountDiffersFromCommitted).toBe(true);
    // JSON-serialized via Decimal's own toJSON()/toString() (same as every other money field
    // in this codebase's API responses — see CLAUDE.md's contract-pipeline entry) — trailing
    // zeros are normalized away, unlike the .toFixed(2) comparisons used elsewhere in this
    // file against raw Decimal objects read straight from the DB.
    expect(res.body.committedPrincipal).toBe("50000");
    expect(res.body.amountReceived).toBe("49975");
    // The response's own investment object carries BOTH figures, unchanged/set respectively —
    // no need to re-fetch to see them.
    expect(res.body.investment.principal.toString()).toBe("50000");
    expect(res.body.investment.amountReceived.toString()).toBe("49975");

    const updated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    // The signed figure — untouched.
    expect(updated.principal.toFixed(2)).toBe("50000.00");
    // The real money — recorded separately.
    expect(updated.amountReceived!.toFixed(2)).toBe("49975.00");

    const depositTx = await prisma.ledgerTransaction.findFirstOrThrow({
      where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id },
    });
    expect(depositTx.remarks).toContain("49975.00");
    expect(depositTx.remarks).toContain("50000.00");
  });

  it("a short deposit BEYOND the absorption limit: funds-received now BLOCKS instead of activating — see the dedicated short-deposit describe block below for the current rule (superseded: this $5,000 shortfall on a $50,000 principal used to activate at the real amount received; it is now well over SHORT_DEPOSIT_ABSORB_LIMIT_USD and must block)", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    // A genuine shortfall — bank charges along the way (MoneyFlow open question #5, resolved by
    // the short-deposit product decision) — $5,000 is far over the $100 absorption limit.
    const fundsRes = await recordFundsReceived(investment.id, "45000.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(true);
    expect(fundsRes.body.shortfall).toBe("5000");
    expect(fundsRes.body.approvalRequest).toBeNull();

    const afterFunding = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(afterFunding.status).toBe("funding_shortfall"); // blocked, not funding_received/pending_approval
    expect(afterFunding.principal.toFixed(2)).toBe("50000.00"); // signed figure, untouched
    expect(afterFunding.amountReceived!.toFixed(2)).toBe("45000.00"); // the real money, still recorded

    // The real deposit is still posted (money genuinely arrived) — but nothing beyond that.
    const depositTx = await prisma.ledgerTransaction.findFirstOrThrow({
      where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id },
    });
    expect(depositTx.remarks).toContain("Activation is blocked");

    const activationTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "investment_activation", sourceType: "investment", sourceId: investment.id },
    });
    expect(activationTx).toBeNull();

    const pendingApprovalCount = await prisma.approvalRequest.count({
      where: { entityType: "investment", entityId: investment.id },
    });
    expect(pendingApprovalCount).toBe(0); // no approval raised — nothing to approve yet
  });
});

describe("Investment activation — short deposits (the company absorption limit, SHORT_DEPOSIT_ABSORB_LIMIT_USD)", () => {
  async function assertBalanceMatchesPostingsFor(key: { ownerType: "investor" | "category" | "platform"; ownerId: string; accountType: string }) {
    const { accountId, balance } = await getAccountBalance(key as never);
    if (!accountId) return;
    const recomputed = await recomputeAccountBalanceFromPostings(accountId);
    expect(balance.equals(recomputed)).toBe(true);
  }

  it("exact amount received: unchanged behaviour, no shortfall_absorbed transaction, response fields correct", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "50000.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(false);
    expect(fundsRes.body.shortfall).toBe("0");

    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const shortfallTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "shortfall_absorbed", sourceType: "investment", sourceId: investment.id },
    });
    expect(shortfallTx).toBeNull(); // no absorption needed for an exact match
    expect(await prisma.ledgerTransaction.count({ where: { type: "bank_fee" } })).toBe(0); // and no fee

    const lockedPrincipal = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "locked_principal" });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("50000.00");

    const getRes = await request(app)
      .get(`/investments/${investment.id}`)
      .set(headersFor(user.id, ["investor"]));
    expect(getRes.status).toBe(200);
    expect(getRes.body.investment.principal.toString()).toBe("50000");
    expect(getRes.body.investment.amountReceived.toString()).toBe("50000");
    expect(getRes.body.investment.shortfall.toString()).toBe("0");
  });

  it("short by $25: activates at the full committed principal, ledger balances, the company's contribution is visible and correctly attributed", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "49975.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(false);
    expect(fundsRes.body.shortfall).toBe("25");

    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const activated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(activated.status).toBe("active");

    // Deployed at the FULL committed principal, not merely the $49,975 received.
    const categoryBalance = await getAccountBalance({ ownerType: "category", ownerId: category.id, accountType: "category_allocation" });
    expect(categoryBalance.balance.toFixed(2)).toBe("50000.00");

    const lockedPrincipal = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "locked_principal" });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("50000.00"); // the committed principal, per the product rule

    const pendingDeposit = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "pending_deposit" });
    expect(pendingDeposit.balance.toFixed(2)).toBe("0.00"); // fully drained, not left short or negative

    const principalAccount = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "principal" });
    expect(principalAccount.balance.toFixed(2)).toBe("0.00"); // drained to 0, not -25.00

    // the company's contribution is two separate, individually balanced transactions on this
    // investment: shortfall_absorbed (the mechanical pending_deposit/principal top-up only) and
    // bank_fee (the expense recognition — a dedicated, accumulating bricketx_bank_fee_expense
    // account, with manual_adjustment as its neutral plug). The fee is never embedded in the top-up.
    const sumOf = (rows: { amount: Prisma.Decimal }[]) => rows.reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));

    const shortfallTx = await prisma.ledgerTransaction.findFirstOrThrow({
      where: { type: "shortfall_absorbed", sourceType: "investment", sourceId: investment.id },
      include: { postings: { include: { account: true } } },
    });
    expect(shortfallTx.reference).toBe(investment.internalRef);
    expect(shortfallTx.remarks).toContain("25.00");
    expect(shortfallTx.remarks).toContain("The company");
    expect(shortfallTx.postings).toHaveLength(2);
    expect(shortfallTx.postings.map((p) => `${p.direction} ${p.account.ownerType}.${p.account.accountType} ${p.amount.toFixed(2)}`).sort()).toEqual([
      "credit investor.principal 25.00",
      "debit investor.pending_deposit 25.00",
    ]);
    expect(sumOf(shortfallTx.postings.filter((p) => p.direction === "debit")).equals(sumOf(shortfallTx.postings.filter((p) => p.direction === "credit")))).toBe(true);
    // Nothing platform-side, and nothing of the expense, is left inside the top-up.
    expect(shortfallTx.postings.some((p) => p.account.accountType === "bricketx_bank_fee_expense")).toBe(false);

    const feeTxs = await prisma.ledgerTransaction.findMany({
      where: { type: "bank_fee", sourceType: "investment", sourceId: investment.id },
      include: { postings: { include: { account: true } } },
    });
    expect(feeTxs).toHaveLength(1); // traceable to this investment through its source
    const feeTx = feeTxs[0];
    expect(feeTx.reference).toBe(investment.internalRef);
    expect(feeTx.remarks).toContain("25.00");
    // Both were booked by the activation approval, so both name its requester and its approver.
    for (const booked of [shortfallTx, feeTx]) {
      expect(booked.maker).toBe(financeAdmin.id);
      expect(booked.checker).toBe(checker.id);
    }
    expect(feeTx.postings).toHaveLength(2);
    expect(feeTx.postings.map((p) => `${p.direction} ${p.account.ownerType}.${p.account.accountType} ${p.amount.toFixed(2)}`).sort()).toEqual([
      "credit platform.manual_adjustment 25.00", // the neutral plug for the expense recognition
      "debit platform.bricketx_bank_fee_expense 25.00", // grows the expense — never credited by this flow
    ]);
    expect(sumOf(feeTx.postings.filter((p) => p.direction === "debit")).equals(sumOf(feeTx.postings.filter((p) => p.direction === "credit")))).toBe(true);

    // The dedicated account's own balance is directly readable — the whole point of this design.
    const expenseBalance = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" });
    expect(expenseBalance.balance.toFixed(2)).toBe("25.00");

    // Every balance reconciles against its own posting history, including the two platform
    // accounts touched here.
    for (const key of [
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "pending_deposit" },
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "principal" },
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "locked_principal" },
      { ownerType: "category" as const, ownerId: category.id, accountType: "category_allocation" },
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment" },
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" },
    ]) {
      await assertBalanceMatchesPostingsFor(key);
    }

    // Both figures correct in the API response.
    const getRes = await request(app)
      .get(`/investments/${investment.id}`)
      .set(headersFor(user.id, ["investor"]));
    expect(getRes.body.investment.principal.toString()).toBe("50000");
    expect(getRes.body.investment.amountReceived.toString()).toBe("49975");
    expect(getRes.body.investment.shortfall.toString()).toBe("25");
  });

  it("short by exactly $100: absorbed", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "49900.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(false);
    expect(fundsRes.body.shortfall).toBe("100");

    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const activated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(activated.status).toBe("active");

    const lockedPrincipal = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "locked_principal" });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("50000.00");

    const shortfallTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "shortfall_absorbed", sourceType: "investment", sourceId: investment.id },
    });
    expect(shortfallTx).not.toBeNull();
    const feeTx = await prisma.ledgerTransaction.findFirstOrThrow({
      where: { type: "bank_fee", sourceType: "investment", sourceId: investment.id },
      include: { postings: true },
    });
    expect(feeTx.postings.every((p) => p.amount.toFixed(2) === "100.00")).toBe(true);
  });

  it("short by $100.01: activation is refused (funds-received blocks it, never reaches an approval)", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "49899.99", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(true);
    expect(fundsRes.body.shortfall).toBe("100.01");
    expect(fundsRes.body.approvalRequest).toBeNull();

    const blocked = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(blocked.status).toBe("funding_shortfall");

    const activationTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "investment_activation", sourceType: "investment", sourceId: investment.id },
    });
    expect(activationTx).toBeNull();
  });

  it("short by a large amount: refused, clearly, with the real deposit still recorded", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "200000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "150000.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(true);
    expect(fundsRes.body.shortfall).toBe("50000");

    const blocked = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(blocked.status).toBe("funding_shortfall");
    expect(blocked.amountReceived!.toFixed(2)).toBe("150000.00"); // the real deposit is still on record

    const depositTx = await prisma.ledgerTransaction.findFirstOrThrow({
      where: { type: "deposit_received", sourceType: "investment", sourceId: investment.id },
    });
    const depositCredit = depositTx.reference; // just confirm the transaction exists and is real
    expect(depositCredit).toBe(investment.internalRef);
  });

  it("category allocations still sum exactly to the deployed (committed) amount, with weights that don't divide cleanly, once a shortfall is absorbed", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });

    const weights = ["0.1000", "0.1500", "0.2000", "0.2500", "0.3000"];
    const categories = await Promise.all(weights.map(() => createCategory()));
    const pkg = await createPublishedPackageWithAllocations({
      allocations: categories.map((c, i) => ({ categoryId: c.id, weight: weights[i] })),
    });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "123456.78",
      status: "pending_funding",
    });

    // Short by $60 — within the absorption limit.
    const fundsRes = await recordFundsReceived(investment.id, "123396.78", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(false);
    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    let sum = new Prisma.Decimal(0);
    for (const c of categories) {
      const balance = await getAccountBalance({ ownerType: "category", ownerId: c.id, accountType: "category_allocation" });
      sum = sum.plus(balance.balance);
    }
    // Sums to the full COMMITTED principal (123456.78), not the $123,396.78 actually received.
    expect(sum.toFixed(2)).toBe("123456.78");

    const lockedPrincipal = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "locked_principal" });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("123456.78");

    for (const key of [
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "pending_deposit" },
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "principal" },
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "locked_principal" },
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment" },
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" },
      ...categories.map((c) => ({ ownerType: "category" as const, ownerId: c.id, accountType: "category_allocation" })),
    ]) {
      await assertBalanceMatchesPostingsFor(key);
    }
  });

  it("bricketx_bank_fee_expense's balance grows with every absorbed charge, rather than netting to zero — after two investments each absorbing $25, it reads $50.00", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });

    const balanceKey = { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" };

    // Before any absorption, nothing has ever posted to this account.
    const before = await getAccountBalance(balanceKey);
    expect(before.balance.toFixed(2)).toBe("0.00");

    // First investment: short by $25, absorbed.
    const category1 = await createCategory();
    const pkg1 = await createPublishedPackageWithAllocations({ categoryId: category1.id });
    const investment1 = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg1.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });
    const fundsRes1 = await recordFundsReceived(investment1.id, "49975.00", financeAdmin.id, ["finance_admin"]);
    await approve(fundsRes1.body.approvalRequest.id, checker.id, ["admin"]);

    const afterFirst = await getAccountBalance(balanceKey);
    expect(afterFirst.balance.toFixed(2)).toBe("25.00");

    // Second, entirely separate investment: also short by $25, also absorbed.
    const category2 = await createCategory();
    const pkg2 = await createPublishedPackageWithAllocations({ categoryId: category2.id });
    const investment2 = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg2.package.id,
      principal: "30000.00",
      status: "pending_funding",
    });
    const fundsRes2 = await recordFundsReceived(investment2.id, "29975.00", financeAdmin.id, ["finance_admin"]);
    await approve(fundsRes2.body.approvalRequest.id, checker.id, ["admin"]);

    const afterSecond = await getAccountBalance(balanceKey);
    expect(afterSecond.balance.toFixed(2)).toBe("50.00"); // grew, not netted back to 0

    await assertBalanceMatchesPostingsFor(balanceKey);
  });
});

describe("Investment activation — overpayments (capped at committed principal, excess routed to suspense)", () => {
  async function assertBalanceMatchesPostingsFor(key: { ownerType: "investor" | "category" | "platform"; ownerId: string; accountType: string }) {
    const { accountId, balance } = await getAccountBalance(key as never);
    if (!accountId) return;
    const recomputed = await recomputeAccountBalanceFromPostings(accountId);
    expect(balance.equals(recomputed)).toBe(true);
  }

  it("an overpayment: deployment is capped at the committed principal, the excess is routed to suspense, and everything still balances", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "50500.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(false); // overpayment never blocks
    expect(fundsRes.body.shortfall).toBe("-500"); // negative — an overpayment, not a shortfall

    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const activated = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(activated.status).toBe("active");

    // Deployed at the CAPPED committed principal, not the full $50,500 received.
    const categoryBalance = await getAccountBalance({ ownerType: "category", ownerId: category.id, accountType: "category_allocation" });
    expect(categoryBalance.balance.toFixed(2)).toBe("50000.00");

    const lockedPrincipal = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "locked_principal" });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("50000.00"); // capped, not 50500

    const pendingDeposit = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "pending_deposit" });
    expect(pendingDeposit.balance.toFixed(2)).toBe("0.00"); // fully drained, not left with the excess

    const principalAccount = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "principal" });
    expect(principalAccount.balance.toFixed(2)).toBe("0.00"); // drained to 0, not left at 500

    // The excess is visible in suspense, for an admin to resolve.
    const suspense = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" });
    expect(suspense.balance.toFixed(2)).toBe("500.00");

    const overpaymentTx = await prisma.ledgerTransaction.findFirstOrThrow({
      where: { type: "overpayment_routed_to_suspense", sourceType: "investment", sourceId: investment.id },
      include: { postings: { include: { account: true } } },
    });
    expect(overpaymentTx.reference).toBe(investment.internalRef);
    expect(overpaymentTx.remarks).toContain("500.00");
    expect(overpaymentTx.remarks).toContain("suspense");
    expect(overpaymentTx.maker).toBe(financeAdmin.id);
    expect(overpaymentTx.checker).toBe(checker.id);
    expect(overpaymentTx.postings).toHaveLength(4);
    for (const p of overpaymentTx.postings) {
      expect(p.amount.toFixed(2)).toBe("500.00");
    }
    const totalDebits = overpaymentTx.postings.filter((p) => p.direction === "debit").reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
    const totalCredits = overpaymentTx.postings.filter((p) => p.direction === "credit").reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0));
    expect(totalDebits.equals(totalCredits)).toBe(true); // balanced on its own

    const suspensePosting = overpaymentTx.postings.find((p) => p.account.accountType === "suspense")!;
    expect(suspensePosting.direction).toBe("debit");
    expect(suspensePosting.account.ownerType).toBe("platform");

    // No expense recognized for an overpayment — this isn't a cost the company bore.
    const expenseTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "shortfall_absorbed", sourceType: "investment", sourceId: investment.id },
    });
    expect(expenseTx).toBeNull();
    expect(await prisma.ledgerTransaction.count({ where: { type: "bank_fee" } })).toBe(0);
    const expenseBalance = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" });
    expect(expenseBalance.balance.toFixed(2)).toBe("0.00");

    for (const key of [
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "pending_deposit" },
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "principal" },
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "locked_principal" },
      { ownerType: "category" as const, ownerId: category.id, accountType: "category_allocation" },
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" },
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment" },
    ]) {
      await assertBalanceMatchesPostingsFor(key);
    }

    // Both figures correct in the API response — shortfall reads negative for an overpayment.
    const getRes = await request(app)
      .get(`/investments/${investment.id}`)
      .set(headersFor(user.id, ["investor"]));
    expect(getRes.body.investment.principal.toString()).toBe("50000");
    expect(getRes.body.investment.amountReceived.toString()).toBe("50500");
    expect(getRes.body.investment.shortfall.toString()).toBe("-500");
  });

  it("a LARGE overpayment: still capped and routed to suspense correctly, with weights that don't divide cleanly", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });

    const weights = ["0.1000", "0.1500", "0.2000", "0.2500", "0.3000"];
    const categories = await Promise.all(weights.map(() => createCategory()));
    const pkg = await createPublishedPackageWithAllocations({
      allocations: categories.map((c, i) => ({ categoryId: c.id, weight: weights[i] })),
    });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "123456.78",
      status: "pending_funding",
    });

    // Overpaid by a large amount ($100,000) — no upper limit on an overpayment, unlike shortfalls.
    const fundsRes = await recordFundsReceived(investment.id, "223456.78", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.blocked).toBe(false);
    expect(fundsRes.body.shortfall).toBe("-100000");

    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    let sum = new Prisma.Decimal(0);
    for (const c of categories) {
      const balance = await getAccountBalance({ ownerType: "category", ownerId: c.id, accountType: "category_allocation" });
      sum = sum.plus(balance.balance);
    }
    // Sums to the CAPPED committed principal (123456.78), not the $223,456.78 received.
    expect(sum.toFixed(2)).toBe("123456.78");

    const lockedPrincipal = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "locked_principal" });
    expect(lockedPrincipal.balance.toFixed(2)).toBe("123456.78");

    const suspense = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" });
    expect(suspense.balance.toFixed(2)).toBe("100000.00");

    const pendingDeposit = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "pending_deposit" });
    expect(pendingDeposit.balance.toFixed(2)).toBe("0.00");
    const principalAccount = await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "principal" });
    expect(principalAccount.balance.toFixed(2)).toBe("0.00");

    for (const key of [
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "pending_deposit" },
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "principal" },
      { ownerType: "investor" as const, ownerId: investorProfile.id, accountType: "locked_principal" },
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" },
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment" },
      ...categories.map((c) => ({ ownerType: "category" as const, ownerId: c.id, accountType: "category_allocation" })),
    ]) {
      await assertBalanceMatchesPostingsFor(key);
    }
  });

  it("exact amount received: unaffected by the overpayment cap logic (no overpayment_routed_to_suspense transaction)", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const fundsRes = await recordFundsReceived(investment.id, "50000.00", financeAdmin.id, ["finance_admin"]);
    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const overpaymentTx = await prisma.ledgerTransaction.findFirst({
      where: { type: "overpayment_routed_to_suspense", sourceType: "investment", sourceId: investment.id },
    });
    expect(overpaymentTx).toBeNull();

    const suspense = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" });
    expect(suspense.balance.toFixed(2)).toBe("0.00");

    // Nothing was set aside, so nobody is told anything about an excess.
    expect(await prisma.notification.count({ where: { type: "payments.overpayment_held" } })).toBe(0);
  });

  // The excess is the investor's own money sitting with us and no queue shows it, so activation
  // tells every payments admin when it sets one aside — and only then, and without an amount.
  it("an overpayment tells every payments admin (and no one else), with no amount or personal data", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.package.id,
      principal: "50000.00",
      status: "pending_funding",
    });

    const worker = createNotificationWorker();
    try {
      const fundsRes = await recordFundsReceived(investment.id, "50500.00", financeAdmin.id, ["finance_admin"]);
      expect(fundsRes.status).toBe(200);
      // Nothing is set aside until activation, so nothing is said yet.
      expect(await prisma.notification.count({ where: { type: "payments.overpayment_held" } })).toBe(0);

      const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
      expect(approveRes.status).toBe(200);

      // The bell alone (October 26: not on the list of work emailed to admins), with fixed copy and no amount or personal data.
      const rows = await prisma.notification.findMany({ where: { channel: "in_app", type: "payments.overpayment_held" } });
      expect(rows.map((r) => r.userId).sort()).toEqual([financeAdmin.id, checker.id, superAdmin.id].sort());
      expect(rows.map((r) => r.userId)).not.toContain(compliance.id);
      expect(await prisma.notification.count({ where: { channel: "email", type: "payments.overpayment_held" } })).toBe(0);

      const bell = await request(app).get("/admin/notifications").set(authHeaderFor(financeAdmin.id, { roles: ["finance_admin"] }));
      const item = bell.body.items.find((i: { type: string }) => i.type === "payments.overpayment_held");
      const everything = `${item.title}\n${item.text}`;
      expect(everything).not.toContain("500");
      expect(everything).not.toContain(investment.internalRef);
      expect(everything).not.toContain(investorProfile.fullName);
      expect(everything).not.toContain("$");
    } finally {
      await worker.close();
    }
  });
});
