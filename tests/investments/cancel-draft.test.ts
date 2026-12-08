import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { InvestmentStatus } from "../../src/generated/prisma/client";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";

async function setup(status: InvestmentStatus = "draft") {
  const { user, investorProfile } = await createApprovedInvestor();
  const { package: pkg } = await createPublishedPackageWithAllocations();
  const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status });
  return { user, investorProfile, pkg, investment, headers: authHeaderFor(user.id, { roles: ["investor"] }) };
}

const cancel = (id: string, headers: Record<string, string>) => request(app).post(`/investments/${id}/cancel`).set(headers);

async function ledgerCounts() {
  const [accounts, transactions, postings] = await Promise.all([prisma.ledgerAccount.count(), prisma.ledgerTransaction.count(), prisma.ledgerPosting.count()]);
  return { accounts, transactions, postings };
}

describe("An investor cancelling their own draft investment", () => {
  it("moves it to cancelled with one event and one audit entry, keeps the row and books nothing", async () => {
    const { user, investorProfile, investment, headers } = await setup();
    const before = await ledgerCounts();

    const res = await cancel(investment.id, headers);
    expect(res.status).toBe(200);
    expect(res.body.investment.id).toBe(investment.id);
    expect(res.body.investment.status).toBe("cancelled");

    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(row.status).toBe("cancelled");
    const events = await prisma.investmentEvent.findMany({ where: { investmentId: investment.id, type: "cancelled_by_investor" } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ fromStatus: "draft", toStatus: "cancelled", actorKind: "investor", actorId: user.id });
    const audits = await prisma.auditLog.findMany({ where: { action: "investment_cancelled_by_investor", entityId: investment.id } });
    expect(audits).toHaveLength(1);
    expect(audits[0].actor).toBe(user.id);
    expect(JSON.parse(String(audits[0].details))).toEqual({ investorId: investorProfile.id });

    expect(await ledgerCounts()).toEqual(before);
    expect(await prisma.notification.count()).toBe(0);
  });

  it("is idempotent: a second cancel answers the same and records nothing more", async () => {
    const { investment, headers } = await setup();
    const first = await cancel(investment.id, headers);
    const second = await cancel(investment.id, headers);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await prisma.investmentEvent.count({ where: { investmentId: investment.id, type: "cancelled_by_investor" } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "investment_cancelled_by_investor", entityId: investment.id } })).toBe(1);
  });

  it("frees the package for a fresh draft", async () => {
    const { investorProfile, pkg, investment, headers } = await setup();
    expect((await cancel(investment.id, headers)).status).toBe(200);
    const again = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id });
    expect(again.status).toBe("draft");
  });

  it("404s for another investor's draft and changes nothing", async () => {
    const { investment } = await setup();
    const other = await createApprovedInvestor();
    const res = await cancel(investment.id, authHeaderFor(other.user.id, { roles: ["investor"] }));
    expect(res.status).toBe(404);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("draft");
  });

  it.each(["docs_signed", "pending_funding", "funding_received", "active"] as const)("409s once the investment is %s", async (status) => {
    const { investment, headers } = await setup(status);
    const res = await cancel(investment.id, headers);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("INVESTMENT_NOT_CANCELLABLE");
    expect(res.body.error.message).toMatch(/signed/);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe(status);
  });

  it("409s for an investment cancelled some other way (no investor-cancel event)", async () => {
    const { investment, headers } = await setup("cancelled");
    const res = await cancel(investment.id, headers);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("INVESTMENT_NOT_CANCELLABLE");
    expect(await prisma.investmentEvent.count({ where: { investmentId: investment.id } })).toBe(0);
  });

  it("409s for a reinvestment draft", async () => {
    const { investorProfile, pkg, investment, headers } = await setup();
    const source = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status: "matured" });
    await prisma.investment.update({ where: { id: investment.id }, data: { reinvestedFromInvestmentId: source.id } });
    const res = await cancel(investment.id, headers);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/reinvestment/);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("draft");
  });

  it("409s for a draft with a deposit tied to it", async () => {
    const { investment, headers } = await setup();
    const pt = await prisma.paymentTransaction.create({
      data: { direction: "inbound", method: "wire_swift", airwallexRef: "dep_cancel_draft", amount: "1000.00", currency: "USD", status: "completed", createdAt: new Date() },
    });
    await prisma.reconciliation.create({ data: { paymentTransactionId: pt.id, status: "exception", unmatchedReason: "no_reference", investmentId: investment.id } });
    const res = await cancel(investment.id, headers);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/payment on record/);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("draft");
  });
});
