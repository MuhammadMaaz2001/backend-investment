import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";

// Item 3 of the admin-investments task — see CLAUDE.md's admin-investments entry for why this
// is a generic /admin/ledger/transactions?sourceType=&sourceId= route rather than nested under
// /admin/investments. Read-only: this suite never posts anything itself — every ledger row it
// asserts on is produced by driving the real investor-facing/admin flows (commit -> docs_signed
// -> funds-received -> approve), exactly the ledger writer's own tests already do.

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

async function fetchLedger(sourceType: string, sourceId: string, callerId: string, callerRoles: string[]) {
  return request(app)
    .get(`/admin/ledger/transactions?sourceType=${sourceType}&sourceId=${sourceId}`)
    .set(headersFor(callerId, callerRoles));
}

describe("Admin ledger read — role gating and query validation", () => {
  it("401 unauthenticated, 403 for investor/compliance_admin, 200 for finance_admin/admin/super_admin", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id });

    const unauth = await request(app).get(`/admin/ledger/transactions?sourceType=investment&sourceId=${investment.id}`);
    expect(unauth.status).toBe(401);

    const { user: investor } = await createAdmin({ roles: ["investor"] });
    const investorRes = await fetchLedger("investment", investment.id, investor.id, ["investor"]);
    expect(investorRes.status).toBe(403);

    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const complianceRes = await fetchLedger("investment", investment.id, compliance.id, ["compliance_admin"]);
    expect(complianceRes.status).toBe(403);

    for (const role of ["finance_admin", "admin", "super_admin"]) {
      const { user } = await createAdmin({ roles: [role] });
      const res = await fetchLedger("investment", investment.id, user.id, [role]);
      expect(res.status).toBe(200);
    }
  });

  it("422s when sourceType or sourceId is missing/invalid", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });

    const noParams = await request(app).get("/admin/ledger/transactions").set(headersFor(user.id, ["admin"]));
    expect(noParams.status).toBe(422);

    const badSourceType = await request(app)
      .get(`/admin/ledger/transactions?sourceType=not_a_real_type&sourceId=${randomUUID()}`)
      .set(headersFor(user.id, ["admin"]));
    expect(badSourceType.status).toBe(422);

    const badSourceId = await request(app)
      .get("/admin/ledger/transactions?sourceType=investment&sourceId=not-a-uuid")
      .set(headersFor(user.id, ["admin"]));
    expect(badSourceId.status).toBe(422);
  });

  it("an unrelated/never-posted sourceId returns an empty list, not an error", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const res = await fetchLedger("investment", randomUUID(), user.id, ["admin"]);
    expect(res.status).toBe(200);
    expect(res.body.transactions).toEqual([]);
    expect(res.body.total).toBe(0);
  });
});

describe("Admin ledger read — matches the actual postings", () => {
  it("exact-amount activation: the read returns deposit_received + investment_activation with the real posting amounts/accounts, nothing else", async () => {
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
    expect(fundsRes.status).toBe(200);
    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const ledgerRes = await fetchLedger("investment", investment.id, financeAdmin.id, ["finance_admin"]);
    expect(ledgerRes.status).toBe(200);

    // Cross-check against the real DB rows — the API response must be a faithful projection.
    const dbTxs = await prisma.ledgerTransaction.findMany({
      where: { sourceType: "investment", sourceId: investment.id },
      include: { postings: { include: { account: true } } },
      orderBy: { transactionDate: "asc" },
    });
    expect(dbTxs.map((t) => t.type).sort()).toEqual(["deposit_received", "investment_activation"]);
    expect(ledgerRes.body.total).toBe(dbTxs.length);
    expect(ledgerRes.body.transactions).toHaveLength(dbTxs.length);

    for (let i = 0; i < dbTxs.length; i += 1) {
      const dbTx = dbTxs[i];
      const apiTx = ledgerRes.body.transactions[i];
      expect(apiTx.id).toBe(dbTx.id);
      expect(apiTx.type).toBe(dbTx.type);
      expect(apiTx.reference).toBe(dbTx.reference);
      expect(apiTx.sourceType).toBe("investment");
      expect(apiTx.sourceId).toBe(investment.id);
      expect(apiTx.postings).toHaveLength(dbTx.postings.length);

      const dbPostingsSorted = [...dbTx.postings].sort((a, b) => a.id.localeCompare(b.id));
      const apiPostingsSorted = [...apiTx.postings].sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id));
      for (let j = 0; j < dbPostingsSorted.length; j += 1) {
        const dbP = dbPostingsSorted[j];
        const apiP = apiPostingsSorted[j];
        expect(apiP.id).toBe(dbP.id);
        expect(apiP.direction).toBe(dbP.direction);
        expect(apiP.amount).toBe(dbP.amount.toFixed(2));
        expect(apiP.account.id).toBe(dbP.account.id);
        expect(apiP.account.ownerType).toBe(dbP.account.ownerType);
        expect(apiP.account.ownerId).toBe(dbP.account.ownerId);
        expect(apiP.account.accountType).toBe(dbP.account.accountType);
      }
    }

    // Debits equal credits within each returned transaction — the invariant the ledger writer
    // itself enforces, re-verified here purely from what the read endpoint returned.
    for (const tx of ledgerRes.body.transactions) {
      const debits = tx.postings.filter((p: { direction: string }) => p.direction === "debit").reduce((s: number, p: { amount: string }) => s + Number(p.amount), 0);
      const credits = tx.postings.filter((p: { direction: string }) => p.direction === "credit").reduce((s: number, p: { amount: string }) => s + Number(p.amount), 0);
      expect(debits).toBeCloseTo(credits, 2);
    }
  });

  it("shortfall activation: the read includes shortfall_absorbed with the company's contribution correctly attributed", async () => {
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

    const fundsRes = await recordFundsReceived(investment.id, "49975.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    expect(fundsRes.body.shortfall).toBe("25");
    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const ledgerRes = await fetchLedger("investment", investment.id, financeAdmin.id, ["finance_admin"]);
    expect(ledgerRes.status).toBe(200);
    const types = ledgerRes.body.transactions.map((t: { type: string }) => t.type);
    // The top-up and its fee are separate entries, posted back to back (order between the two isn't asserted).
    expect(types[0]).toBe("deposit_received");
    expect(types[3]).toBe("investment_activation");
    expect(types.slice(1, 3).sort()).toEqual(["bank_fee", "shortfall_absorbed"]);

    const shortfallTx = ledgerRes.body.transactions.find((t: { type: string }) => t.type === "shortfall_absorbed");
    expect(shortfallTx.postings).toHaveLength(2);
    const feeTx = ledgerRes.body.transactions.find((t: { type: string }) => t.type === "bank_fee");
    expect(feeTx.postings).toHaveLength(2);
    const expenseLeg = feeTx.postings.find((p: { account: { accountType: string } }) => p.account.accountType === "bricketx_bank_fee_expense");
    expect(expenseLeg).toBeDefined();
    expect(expenseLeg.direction).toBe("debit");
    expect(expenseLeg.amount).toBe("25.00");
  });

  it("overpayment activation: the read includes overpayment_routed_to_suspense with the excess correctly attributed", async () => {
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

    const fundsRes = await recordFundsReceived(investment.id, "55000.00", financeAdmin.id, ["finance_admin"]);
    expect(fundsRes.status).toBe(200);
    const approveRes = await approve(fundsRes.body.approvalRequest.id, checker.id, ["admin"]);
    expect(approveRes.status).toBe(200);

    const ledgerRes = await fetchLedger("investment", investment.id, financeAdmin.id, ["finance_admin"]);
    expect(ledgerRes.status).toBe(200);
    const types = ledgerRes.body.transactions.map((t: { type: string }) => t.type);
    expect(types).toEqual(["deposit_received", "overpayment_routed_to_suspense", "investment_activation"]);

    const overpaymentTx = ledgerRes.body.transactions.find((t: { type: string }) => t.type === "overpayment_routed_to_suspense");
    expect(overpaymentTx.postings).toHaveLength(4);
    const suspenseLeg = overpaymentTx.postings.find((p: { account: { accountType: string } }) => p.account.accountType === "suspense");
    expect(suspenseLeg).toBeDefined();
    expect(suspenseLeg.direction).toBe("debit");
    expect(suspenseLeg.amount).toBe("5000.00");

    // Activation deploys only the committed principal, not the full amount received.
    const activationTx = ledgerRes.body.transactions.find((t: { type: string }) => t.type === "investment_activation");
    const totalDebits = activationTx.postings
      .filter((p: { direction: string }) => p.direction === "debit")
      .reduce((s: number, p: { amount: string }) => s + Number(p.amount), 0);
    expect(totalDebits).toBeCloseTo(100000, 2); // 50000 category + 50000 principal->locked_principal
  });
});
