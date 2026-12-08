import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { createFundedInvestment, createInvestorWithPayoutAccount, approveRequest, createAdminWith } from "../factories/refunds";
import { authorPoolingDisclaimer, buildPool, createPooledInvestment, createPoolPackage, payInvestment, poolApi } from "../factories/pools";

/**
 * Pins that a SINGLE investment is untouched by pooled investments. The exact money trail is pinned by tests/investments/activation-golden.test.ts
 * (recorded before activation.ts changed); these are the structural pins around it.
 */

describe("investments that are not pooled behave exactly as before", () => {
  it("a funded ordinary investment raises its own activation request, touches no pool table, and activates alone", async () => {
    await authorPoolingDisclaimer(); // pooling being on offer changes nothing for someone who did not accept it
    const funded = await createFundedInvestment({ principal: "50000.00" });
    expect(funded.investment.status).toBe("pending_approval");
    const requests = await prisma.approvalRequest.findMany({ where: { entityId: funded.investment.id } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ entityType: "investment", action: "activate", status: "pending" });
    expect(funded.investment.poolId).toBeNull();
    expect(funded.investment.poolingAcceptedAt).toBeNull();

    const res = await approveRequest(await createAdminWith(["admin"]), requests[0].id);
    expect(res.status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("active");
    for (const table of [prisma.investmentPool.count(), prisma.investmentPoolEvent.count(), prisma.approvalRequest.count({ where: { entityType: "investment_pool" } })]) expect(await table).toBe(0);
  });

  it("an ordinary investment in the same package as a pool is not drawn into it, and activates on its own approval", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const investor = await createInvestorWithPayoutAccount({ fullName: "Solo Investor" });
    const solo = await createPooledInvestment({ packageId: built.pkg.id, principal: "60000.00", consent: false, investor });
    await payInvestment(solo.investment, "Solo Investor");
    const own = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: solo.investment.id } });
    expect((await approveRequest(await createAdminWith(["admin"]), own.id)).status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: solo.investment.id } })).status).toBe("active");
    // The pool is exactly where it was.
    expect((await prisma.investmentPool.findUniqueOrThrow({ where: { id: built.pool.id } })).status).toBe("awaiting_approval");
    expect(await prisma.investment.count({ where: { poolId: built.pool.id, status: "pending_approval" } })).toBe(2);
    // And it cannot be put in a pool.
    const attempt = await poolApi.add(built.creator, built.pool.id, solo.investment.id);
    expect(attempt.status).toBe(409);
  });

  it("a pooled investment never gets an activation request of its own, whatever its size", async () => {
    const { pkg } = await createPoolPackage({ minInvestment: "1000000.00" });
    const big = await createPooledInvestment({ packageId: pkg.id, principal: "90000.00" });
    await payInvestment(big.investment, big.investorProfile.fullName);
    expect(await prisma.approvalRequest.count({ where: { entityType: "investment" } })).toBe(0);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: big.investment.id } })).status).toBe("funding_received");
  });
});

describe("each pooled member keeps its own terms", () => {
  it("its own payout frequency, principal and category snapshot, and a pool never makes anyone a premium investor", async () => {
    const built = await buildPool({ count: 3, principal: "20000.00" });
    const frequencies = ["quarterly", "half_yearly", "yearly"] as const;
    for (const [i, m] of built.members.entries()) await prisma.investment.update({ where: { id: m.investment.id }, data: { payoutFrequency: frequencies[i], principal: ["20000.00", "25000.00", "30000.00"][i] } });
    for (const m of built.members) {
      const row = await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } });
      await payInvestment(row, m.investorProfile.fullName);
    }
    const { pendingPoolRequest } = await import("../factories/pools");
    expect((await approveRequest(await createAdminWith(["admin"]), (await pendingPoolRequest(built.pool.id))!.id)).status).toBe(200);
    const rows = await prisma.investment.findMany({ where: { poolId: built.pool.id }, include: { allocations: true, investor: true }, orderBy: { principal: "asc" } });
    expect(rows.map((r) => [r.principal.toFixed(2), r.payoutFrequency])).toEqual([["20000.00", "quarterly"], ["25000.00", "half_yearly"], ["30000.00", "yearly"]]);
    for (const r of rows) {
      expect(r.status).toBe("active");
      expect(r.allocations).toHaveLength(2);
      expect(r.investor.isPremium).toBe(false);
      expect(r.maturityDate).toEqual(rows[0].maturityDate);
    }
    const locked = await prisma.ledgerAccount.findMany({ where: { accountType: "locked_principal" } });
    expect(locked.map((a) => a.balance.toFixed(2)).sort()).toEqual(["20000.00", "25000.00", "30000.00"]);
  });
});
