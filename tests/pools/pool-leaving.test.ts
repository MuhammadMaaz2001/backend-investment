import { describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { buildDepositReversedEvent, buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { investmentRefundBody, raiseRefund } from "../factories/refunds";
import { approveRequest, buildPool, createAdminWith, createPooledInvestment, payInvestment, pendingPoolRequest, poolApi } from "../factories/pools";

const statusOf = async (id: string) => (await prisma.investment.findUniqueOrThrow({ where: { id } })).status;
const poolOf = async (id: string) => (await prisma.investment.findUniqueOrThrow({ where: { id } })).poolId;
const poolStatus = async (id: string) => (await prisma.investmentPool.findUniqueOrThrow({ where: { id } })).status;
const requestStatuses = async (poolId: string) => (await prisma.approvalRequest.findMany({ where: { entityType: "investment_pool", entityId: poolId }, orderBy: { createdAt: "asc" } })).map((r) => r.status);

describe("an administrator takes a member out", () => {
  it("while the pool waits for approval: the request is withdrawn, the others wait again, the leaver stays paid and unassigned", async () => {
    const built = await buildPool({ count: 3, principal: "20000.00", fund: true });
    expect(await pendingPoolRequest(built.pool.id)).not.toBeNull();
    const leaver = built.members[2].investment.id;
    const res = await poolApi.remove(built.creator, built.pool.id, leaver, "Investor asked to wait for a bigger pool");
    expect(res.status).toBe(200);
    expect(await requestStatuses(built.pool.id)).toEqual(["withdrawn"]);
    expect(await poolStatus(built.pool.id)).toBe("forming");
    expect(await statusOf(leaver)).toBe("funding_received");
    expect(await poolOf(leaver)).toBeNull();
    for (const m of built.members.slice(0, 2)) expect(await statusOf(m.investment.id)).toBe("funding_received");
    expect(res.body.pool.blockers.map((b: { kind: string }) => b.kind)).toEqual(["total_too_low"]);
    // The leaver is Unassigned and paid: ready to take another member's place.
    const list = await request(app).get("/admin/investments").query({ pool: "unassigned" }).set(built.creator.headers);
    expect(list.body.investments.map((i: { id: string }) => i.id)).toEqual([leaver]);
    // Replaced from Unassigned, the pool is ready again at once and a new request covers the new set.
    expect((await poolApi.add(built.creator, built.pool.id, leaver)).body.pool.status).toBe("awaiting_approval");
    expect(await requestStatuses(built.pool.id)).toEqual(["withdrawn", "pending"]);
  });

  it("a member that has not paid yet can be replaced by one that has", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00" });
    await payInvestment(built.members[0].investment, built.members[0].investorProfile.fullName);
    const paid = await createPooledInvestment({ packageId: built.pkg.id, principal: "25000.00" });
    await payInvestment(paid.investment, paid.investorProfile.fullName);
    const res = await poolApi.replace(built.creator, built.pool.id, built.members[1].investment.id, paid.investment.id);
    expect(res.body.pool).toMatchObject({ status: "awaiting_approval", ready: true });
    expect(await statusOf(built.members[1].investment.id)).toBe("pending_funding"); // never paid, simply out
  });
});

describe("a member's payment goes back to the investor", () => {
  it("a refund of a member's payment cancels it and drops it from the pool at once: the pool's request is withdrawn and the admins are told", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const req = (await pendingPoolRequest(built.pool.id))!;
    const refunder = await createAdminWith(["finance_admin"]);
    const approver = await createAdminWith(["admin"]);
    const [stays, leaves] = built.members;

    const raised = await raiseRefund(refunder, investmentRefundBody(leaves.investment.id));
    expect(raised.status).toBe(201);
    // Raising changes nothing about the pool.
    expect(await poolOf(leaves.investment.id)).toBe(built.pool.id);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("pending");

    const lastChangedBefore = (await prisma.investmentPool.findUniqueOrThrow({ where: { id: built.pool.id } })).lastChangedBy;
    expect((await approveRequest(approver, raised.body.approvalRequestId)).status).toBe(200);
    expect(await statusOf(leaves.investment.id)).toBe("cancelled");
    expect(await poolOf(leaves.investment.id)).toBeNull();
    expect(await requestStatuses(built.pool.id)).toEqual(["withdrawn"]);
    expect(await poolStatus(built.pool.id)).toBe("forming");
    expect(await statusOf(stays.investment.id)).toBe("funding_received");
    // The system, not a person, moved it: nobody becomes the pool's "last changer" because a refund went out.
    const pool = await prisma.investmentPool.findUniqueOrThrow({ where: { id: built.pool.id } });
    expect(pool.lastChangedBy).toBe(lastChangedBefore);
    const gone = await prisma.investmentPoolEvent.findFirstOrThrow({ where: { poolId: built.pool.id, type: "member_removed" } });
    expect(gone).toMatchObject({ investmentId: leaves.investment.id, actorKind: "system" });
    expect(JSON.stringify(gone.metadata)).toContain("automatic");
    expect(await prisma.notification.count({ where: { type: "pools.member_left" } })).toBeGreaterThan(0);
    // The pool still stands and takes a replacement.
    const replacement = await createPooledInvestment({ packageId: built.pkg.id, principal: "25000.00" });
    await payInvestment(replacement.investment, replacement.investorProfile.fullName);
    expect((await poolApi.add(built.creator, built.pool.id, replacement.investment.id)).body.pool.status).toBe("awaiting_approval");
    await expectLedgerConsistent();
  });

  it("a bank reversal of a member's whole payment drops it as funding_reversed, whichever stage the pool is in", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const victim = built.members[1];
    const payment = await prisma.paymentTransaction.findFirstOrThrow({ where: { settlesType: "investment", settlesId: victim.investment.id } });
    const res = await postSignedWebhook(app, buildDepositReversedEvent({ depositId: payment.airwallexRef!, amount: 25000, reference: victim.investment.internalRef }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(res.status).toBe(200);
    expect(await statusOf(victim.investment.id)).toBe("funding_reversed");
    expect(await poolOf(victim.investment.id)).toBeNull();
    expect(await requestStatuses(built.pool.id)).toEqual(["withdrawn"]);
    expect(await statusOf(built.members[0].investment.id)).toBe("funding_received");
    expect((await prisma.investmentPoolEvent.findFirstOrThrow({ where: { poolId: built.pool.id, type: "member_removed" } })).reason).toMatch(/took its payment back/);
    await expectLedgerConsistent();
  });

  it("a bank reversal while the pool is still forming drops the member without disturbing the others", async () => {
    const built = await buildPool({ count: 3, principal: "20000.00" });
    const [a, b] = built.members;
    await payInvestment(a.investment, a.investorProfile.fullName);
    const paid = await payInvestment(b.investment, b.investorProfile.fullName);
    await postSignedWebhook(app, buildDepositReversedEvent({ depositId: paid.depositId, amount: 20000, reference: b.investment.internalRef }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(await statusOf(b.investment.id)).toBe("funding_reversed");
    expect(await poolOf(b.investment.id)).toBeNull();
    expect(await poolOf(a.investment.id)).toBe(built.pool.id);
    expect(await statusOf(a.investment.id)).toBe("funding_received");
  });

  it("an un-matched payment takes the member back to waiting for its money but keeps it in the pool", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const [a, b] = built.members;
    const reconciliation = await prisma.reconciliation.findFirstOrThrow({ where: { investmentId: b.investment.id } });
    const maker = await createAdminWith(["finance_admin"]);
    const proposed = await request(app).post(`/admin/payments/reconciliations/${reconciliation.id}/unmatch`).set(maker.headers).send({ note: "Matched to the wrong investor" });
    expect(proposed.status).toBe(201);
    expect((await approveRequest(await createAdminWith(["admin"]), proposed.body.approvalRequest.id)).status).toBe(200);
    expect(await statusOf(b.investment.id)).toBe("pending_funding");
    expect(await poolOf(b.investment.id)).toBe(built.pool.id);
    expect(await requestStatuses(built.pool.id)).toEqual(["withdrawn"]);
    expect(await poolStatus(built.pool.id)).toBe("forming");
    expect(await statusOf(a.investment.id)).toBe("funding_received");
    // Paid again, the pool is ready again.
    await payInvestment(b.investment, b.investorProfile.fullName);
    expect(await requestStatuses(built.pool.id)).toEqual(["withdrawn", "pending"]);
    await expectLedgerConsistent();
  });

  it("a payment that is no longer enough (one of two deposits reversed) holds the pool and withdraws its request", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00" });
    const [a, b] = built.members;
    await payInvestment(a.investment, a.investorProfile.fullName);
    const first = await payInvestment(b.investment, b.investorProfile.fullName, 15000);
    expect(await statusOf(b.investment.id)).toBe("funding_shortfall");
    const second = await payInvestment(b.investment, b.investorProfile.fullName, 10000);
    expect(await pendingPoolRequest(built.pool.id)).not.toBeNull();
    await postSignedWebhook(app, buildDepositReversedEvent({ depositId: second.depositId, amount: 10000, reference: b.investment.internalRef }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(await statusOf(b.investment.id)).toBe("funding_shortfall");
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();
    expect(await requestStatuses(built.pool.id)).toEqual(["withdrawn"]);
    expect(await statusOf(a.investment.id)).toBe("funding_received");
    expect(first.depositId).toBeTruthy();
  });
});

describe("pool locks: members' payments, administrators and refunds meeting at the same moment", () => {
  async function deadlocks(): Promise<number> {
    const rows = await prisma.$queryRaw<{ deadlocks: bigint }[]>`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`;
    return Number(rows[0]?.deadlocks ?? 0);
  }

  /** A deposit delivered like Airwallex would; returns the HTTP status instead of throwing, so a delivery that fails can be retried as the bank would. */
  async function deliver(depositId: string, reference: string, amount: number, payerName: string) {
    const event = buildDepositSettledEvent({ depositId, amount, reference, payerName });
    return (await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET })).status;
  }
  async function deliverUntilAccepted(depositId: string, reference: string, amount: number, payerName: string) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if ((await deliver(depositId, reference, amount, payerName)) === 200) return attempt;
    }
    throw new Error(`delivery of ${depositId} never succeeded`);
  }

  it("all members paid at the same time: exactly one request, every member waiting on it, and Postgres saw no deadlock", async () => {
    const before = await deadlocks();
    for (let round = 0; round < 4; round += 1) {
      const built = await buildPool({ count: 3, principal: "20000.00" });
      const retries = await Promise.all(built.members.map((m) => deliverUntilAccepted(`dep_${randomUUID()}`, m.investment.internalRef, 20000, m.investorProfile.fullName)));
      expect(retries.every((r) => r >= 0)).toBe(true);
      expect(await requestStatuses(built.pool.id)).toEqual(["pending"]);
      for (const m of built.members) expect(await statusOf(m.investment.id)).toBe("pending_approval");
      expect(await poolStatus(built.pool.id)).toBe("awaiting_approval");
    }
    await new Promise((r) => setTimeout(r, 1500));
    expect(await deadlocks()).toBe(before);
    await expectLedgerConsistent();
  }, 120_000);

  it("payments racing an administrator's removal, addition and replacement leave a consistent pool and no deadlock", async () => {
    const before = await deadlocks();
    for (let round = 0; round < 3; round += 1) {
      const built = await buildPool({ count: 3, principal: "20000.00" });
      const spare = await createPooledInvestment({ packageId: built.pkg.id, principal: "20000.00" });
      const admin = await createAdminWith(["admin"]);
      const [a, b, c] = built.members;
      await deliverUntilAccepted(`dep_${randomUUID()}`, spare.investment.internalRef, 20000, spare.investorProfile.fullName);

      // a and b pay while an administrator swaps c (unpaid) for the already-paid spare, and the spare's own late top-up lands too.
      const outcomes = await Promise.all([
        deliverUntilAccepted(`dep_${randomUUID()}`, a.investment.internalRef, 20000, a.investorProfile.fullName),
        deliverUntilAccepted(`dep_${randomUUID()}`, b.investment.internalRef, 20000, b.investorProfile.fullName),
        poolApi.replace(admin, built.pool.id, c.investment.id, spare.investment.id),
      ]);
      expect(outcomes[2]).toHaveProperty("status");
      expect([200, 409]).toContain((outcomes[2] as { status: number }).status);
      if ((outcomes[2] as { status: number }).status === 409) await poolApi.replace(admin, built.pool.id, c.investment.id, spare.investment.id);

      const inPool = await prisma.investment.findMany({ where: { poolId: built.pool.id } });
      expect(inPool.map((i) => i.id).sort()).toEqual([a.investment.id, b.investment.id, spare.investment.id].sort());
      expect(inPool.every((i) => i.status === "pending_approval")).toBe(true);
      expect(await requestStatuses(built.pool.id)).toContain("pending");
      expect((await requestStatuses(built.pool.id)).filter((s) => s === "pending")).toHaveLength(1);
      expect(await statusOf(c.investment.id)).toBe("pending_funding");
    }
    await new Promise((r) => setTimeout(r, 1500));
    expect(await deadlocks()).toBe(before);
  }, 180_000);

  it("a member's payment racing the administrator who adds that very investment to the pool: either order ends the same, and the delivery is simply retried", async () => {
    const before = await deadlocks();
    for (let round = 0; round < 4; round += 1) {
      const built = await buildPool({ count: 2, principal: "25000.00" });
      const [a, b] = built.members;
      await payInvestment(a.investment, a.investorProfile.fullName);
      await payInvestment(b.investment, b.investorProfile.fullName);
      const late = await createPooledInvestment({ packageId: built.pkg.id, principal: "25000.00" });
      const admin = await createAdminWith(["admin"]);
      const [, added] = await Promise.all([
        deliverUntilAccepted(`dep_${randomUUID()}`, late.investment.internalRef, 25000, late.investorProfile.fullName),
        poolApi.add(admin, built.pool.id, late.investment.id),
      ]);
      if (added.status !== 200) expect(added.status).toBe(409);
      const row = await prisma.investment.findUniqueOrThrow({ where: { id: late.investment.id } });
      if (added.status === 200) {
        expect(row.poolId).toBe(built.pool.id);
        expect((await requestStatuses(built.pool.id)).filter((s) => s === "pending")).toHaveLength(1);
        for (const m of [a, b, late]) expect(await statusOf(m.investment.id)).toBe("pending_approval");
      } else {
        expect(row.poolId).toBeNull();
        expect(row.status).toBe("funding_received");
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
    expect(await deadlocks()).toBe(before);
  }, 180_000);

  it("a refund approved for one member while the others' payments arrive", async () => {
    const before = await deadlocks();
    const built = await buildPool({ count: 3, principal: "20000.00" });
    const [a, b, c] = built.members;
    await payInvestment(c.investment, c.investorProfile.fullName);
    const refunder = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(refunder, investmentRefundBody(c.investment.id));
    expect(raised.status).toBe(201);
    const approver = await createAdminWith(["admin"]);
    const [approved] = await Promise.all([
      approveRequest(approver, raised.body.approvalRequestId),
      deliverUntilAccepted(`dep_${randomUUID()}`, a.investment.internalRef, 20000, a.investorProfile.fullName),
      deliverUntilAccepted(`dep_${randomUUID()}`, b.investment.internalRef, 20000, b.investorProfile.fullName),
    ]);
    expect(approved.status).toBe(200);
    expect(await statusOf(c.investment.id)).toBe("cancelled");
    expect(await poolOf(c.investment.id)).toBeNull();
    // The other two are paid but 40,000 is under the 50,000 a pool needs: waiting, no request.
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();
    for (const m of [a, b]) expect(await statusOf(m.investment.id)).toBe("funding_received");
    await new Promise((r) => setTimeout(r, 1500));
    expect(await deadlocks()).toBe(before);
    await expectLedgerConsistent();
  }, 120_000);
});
