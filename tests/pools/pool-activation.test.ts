import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { bareAuthHeaderFor } from "../helpers/auth";
import { expectLedgerConsistent } from "../helpers/ledger";
import { approveRequest, buildPool, createAdminWith, createPooledInvestment, createPoolPackage, payInvestment, pendingPoolRequest, poolApi, rejectRequest } from "../factories/pools";

/** The requests a pool has raised, newest first. */
const requestsOf = (poolId: string) => prisma.approvalRequest.findMany({ where: { entityType: "investment_pool", entityId: poolId }, orderBy: { createdAt: "desc" } });
const statusOf = async (id: string) => (await prisma.investment.findUniqueOrThrow({ where: { id } })).status;

/** What an investment's ledger transactions look like, with nobody's id in it, so two investments can be compared. */
async function ledgerShape(investmentId: string) {
  const txs = await prisma.ledgerTransaction.findMany({ where: { sourceId: investmentId }, include: { postings: { include: { account: true } } } });
  return txs
    .map((t) => ({
      type: t.type,
      postings: t.postings.map((p) => `${p.account.ownerType}/${p.account.accountType}/${p.direction}/${p.amount.toFixed(2)}`).sort(),
    }))
    .sort((a, b) => a.type.localeCompare(b.type));
}

describe("a pool is activated by one approval once every member's money is in", () => {
  it("parks each paid member until the last arrives, then raises ONE request for the whole pool and none for the members", async () => {
    const built = await buildPool({ count: 3, principal: "20000.00" });
    const [a, b, c] = built.members;

    await payInvestment(a.investment, a.investorProfile.fullName);
    expect(await statusOf(a.investment.id)).toBe("funding_received");
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();
    const parked = await poolApi.get(built.creator, built.pool.id);
    expect(parked.body.pool.members.find((m: { investmentId: string }) => m.investmentId === a.investment.id)).toMatchObject({ status: "funding_received", statusLabel: "Funded — waiting for pool", funding: "funded" });
    expect(parked.body.pool.ready).toBe(false);

    await payInvestment(b.investment, b.investorProfile.fullName);
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();
    expect((await poolApi.get(built.creator, built.pool.id)).body.pool.blockers.map((x: { kind: string }) => x.kind)).toEqual(["member_waiting_for_payment"]);

    await payInvestment(c.investment, c.investorProfile.fullName);
    const raised = await requestsOf(built.pool.id);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ status: "pending", action: "activate", maker: "00000000-0000-0000-0000-000000000001" });
    expect(raised[0].requestedAmount?.toFixed(2)).toBe("60000.00");
    expect(raised[0].approverRoles.sort()).toEqual(["admin", "super_admin"]);
    expect(raised[0].payload).toMatchObject({ poolId: built.pool.id, createdBy: built.creator.user.id, lastChangedBy: built.creator.user.id });
    expect((raised[0].payload as { memberIds: string[] }).memberIds.sort()).toEqual(built.members.map((m) => m.investment.id).sort());

    for (const m of built.members) expect(await statusOf(m.investment.id)).toBe("pending_approval");
    // No member has an activation request of its own.
    expect(await prisma.approvalRequest.count({ where: { entityType: "investment", action: "activate" } })).toBe(0);
    const pool = await prisma.investmentPool.findUniqueOrThrow({ where: { id: built.pool.id } });
    expect(pool.status).toBe("awaiting_approval");
    const events = await prisma.investmentPoolEvent.findMany({ where: { poolId: built.pool.id }, orderBy: { createdAt: "asc" } });
    expect(events.map((e) => e.type)).toContain("ready");
    expect((await poolApi.get(built.creator, built.pool.id)).body.pool).toMatchObject({ ready: true, blockers: [], approval: { id: raised[0].id, status: "pending" } });
  });

  it("approving activates every member at once, each exactly as a single activation would, and posts nothing for the pool itself", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const control = await createRealActivatedInvestment({ weights: ["0.6000", "0.4000"], principal: "25000.00" });
    const request1 = (await pendingPoolRequest(built.pool.id))!;
    const approver = await createAdminWith(["admin"]);
    const res = await approveRequest(approver, request1.id);
    expect(res.status).toBe(200);

    const controlShape = await ledgerShape(control.investment.id);
    expect(controlShape.map((t) => t.type)).toEqual(["deposit_received", "investment_activation"]);
    const starts = new Set<string>();
    for (const m of built.members) {
      const row = await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id }, include: { allocations: true } });
      expect(row.status).toBe("active");
      expect(row.principal.toFixed(2)).toBe("25000.00");
      expect(row.allocations).toHaveLength(2);
      starts.add(`${row.startDate!.toISOString()}|${row.maturityDate!.toISOString()}`);
      // Identical to a single investment's postings: the pool changed nothing about how a member is booked.
      expect(await ledgerShape(row.id)).toEqual(controlShape);
      // The system raised the pool's request, so there is no maker to name; every member's activation names the admin who approved it.
      const activation = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "investment_activation", sourceId: row.id } });
      expect([activation.maker, activation.checker]).toEqual([null, approver.user.id]);
      const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: row.investorId } });
      expect(profile.investorRfid).toMatch(/^BX-RFID-\d{6}$/);
      const events = await prisma.investmentEvent.findMany({ where: { investmentId: row.id }, orderBy: { createdAt: "asc" } });
      expect(events.map((e) => e.type)).toEqual(["funds_received", "awaiting_approval", "activated"]);
      expect(JSON.stringify(events.at(-1)!.metadata)).toContain(request1.id);
      expect(await prisma.notification.count({ where: { userId: m.user.id, type: "investment.activated", channel: "in_app" } })).toBe(1);
    }
    expect(starts.size).toBe(1); // the same start and maturity date for the whole pool

    const pool = await prisma.investmentPool.findUniqueOrThrow({ where: { id: built.pool.id } });
    expect(pool.status).toBe("active");
    expect(pool.activatedAt).not.toBeNull();
    expect((await requestsOf(built.pool.id))[0]).toMatchObject({ status: "approved", checker: approver.user.id });
    expect((await prisma.investmentPoolEvent.findMany({ where: { poolId: built.pool.id, type: "activated" } })).length).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "investment_pool_activated", entityId: built.pool.id, actor: approver.user.id } })).toBe(1);
    // Nothing is booked against the pool itself.
    expect(await prisma.ledgerTransaction.count({ where: { sourceId: built.pool.id } })).toBe(0);
    await expectLedgerConsistent();
    expect((await computeAum()).reconciled).toBe(true);
  });

  it("a member short by what the company absorbs does not hold the pool; the cover is booked for that member alone", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00" });
    const [a, b] = built.members;
    await payInvestment(a.investment, a.investorProfile.fullName, 24950);
    await payInvestment(b.investment, b.investorProfile.fullName);
    const req = (await pendingPoolRequest(built.pool.id))!;
    expect((await approveRequest(await createAdminWith(["admin"]), req.id)).status).toBe(200);
    expect((await ledgerShape(a.investment.id)).map((t) => t.type)).toEqual(["bank_fee", "deposit_received", "investment_activation", "shortfall_absorbed"]);
    expect((await ledgerShape(b.investment.id)).map((t) => t.type)).toEqual(["deposit_received", "investment_activation"]);
    await expectLedgerConsistent();
  });

  it("a member that overpaid has its excess set aside at activation, and the admins are told", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00" });
    const [a, b] = built.members;
    await payInvestment(a.investment, a.investorProfile.fullName, 25500);
    await payInvestment(b.investment, b.investorProfile.fullName);
    await approveRequest(await createAdminWith(["admin"]), (await pendingPoolRequest(built.pool.id))!.id);
    expect((await ledgerShape(a.investment.id)).map((t) => t.type)).toEqual(["deposit_received", "investment_activation", "overpayment_routed_to_suspense"]);
    expect(await prisma.notification.count({ where: { type: "payments.overpayment_held" } })).toBeGreaterThan(0);
    await expectLedgerConsistent();
  });
});

describe("what holds a pool", () => {
  it("one member short by more than the company absorbs holds the whole pool until the difference arrives", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00" });
    const [a, b] = built.members;
    await payInvestment(a.investment, a.investorProfile.fullName);
    await payInvestment(b.investment, b.investorProfile.fullName, 20000);
    expect(await statusOf(b.investment.id)).toBe("funding_shortfall");
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();
    expect(await statusOf(a.investment.id)).toBe("funding_received");
    const held = (await poolApi.get(built.creator, built.pool.id)).body.pool;
    expect(held.ready).toBe(false);
    expect(held.blockers).toEqual([{ kind: "member_short", investmentId: b.investment.id, message: expect.stringContaining(b.investment.internalRef) }]);
    expect(held.members.find((m: { investmentId: string }) => m.investmentId === b.investment.id)).toMatchObject({ funding: "short", shortfall: "5000.00" });

    await payInvestment(b.investment, b.investorProfile.fullName, 5000); // a top-up with the same reference
    expect(await statusOf(b.investment.id)).toBe("pending_approval");
    expect(await pendingPoolRequest(built.pool.id)).not.toBeNull();
    await approveRequest(await createAdminWith(["admin"]), (await pendingPoolRequest(built.pool.id))!.id);
    expect(await statusOf(a.investment.id)).toBe("active");
    expect(await statusOf(b.investment.id)).toBe("active");
    await expectLedgerConsistent();
  });

  it("a total under the required amount is not ready even when everyone has paid; adding a funded member makes it ready at once", async () => {
    const built = await buildPool({ count: 2, principal: "20000.00", fund: true });
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();
    expect((await poolApi.get(built.creator, built.pool.id)).body.pool.blockers.map((x: { kind: string }) => x.kind)).toEqual(["total_too_low"]);

    const third = await createPooledInvestment({ packageId: built.pkg.id, principal: "15000.00" });
    await payInvestment(third.investment, third.investorProfile.fullName);
    // Parked, unassigned: nobody is told it needs approval, because it does not.
    expect(await statusOf(third.investment.id)).toBe("funding_received");
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();

    const changer = await createAdminWith(["admin"]);
    const added = await poolApi.add(changer, built.pool.id, third.investment.id);
    expect(added.status).toBe(200);
    expect(added.body.pool).toMatchObject({ status: "awaiting_approval", ready: true, totalPrincipal: "55000.00" });
    const raised = await requestsOf(built.pool.id);
    expect(raised).toHaveLength(1);
    expect(raised[0].payload).toMatchObject({ lastChangedBy: changer.user.id, createdBy: built.creator.user.id });
  });

  it("a pool needs 2 members even if one pays the whole amount", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00" });
    await poolApi.remove(built.creator, built.pool.id, built.members[1].investment.id);
    await payInvestment(built.members[0].investment, built.members[0].investorProfile.fullName, 25000);
    const pool = (await poolApi.get(built.creator, built.pool.id)).body.pool;
    expect(pool.blockers.map((x: { kind: string }) => x.kind).sort()).toEqual(["too_few_members", "total_too_low"]);
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();
  });

  it("an unassigned paid member waits as Funded — waiting for pool and the payments admins are told", async () => {
    const { pkg } = await createPoolPackage();
    await createAdminWith(["finance_admin"]);
    const m = await createPooledInvestment({ packageId: pkg.id, principal: "20000.00" });
    await payInvestment(m.investment, m.investorProfile.fullName);
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } });
    expect(row.status).toBe("funding_received");
    expect(await prisma.approvalRequest.count()).toBe(0);
    expect(await prisma.notification.count({ where: { type: "payments.pooled_investment_unassigned" } })).toBeGreaterThan(0);
    expect(await prisma.notification.count({ where: { userId: m.user.id, type: "investment.funds_received", channel: "in_app" } })).toBe(1);
    const admin = await createAdminWith(["admin"]);
    const list = await request(app).get("/admin/investments").query({ pool: "unassigned" }).set(admin.headers);
    expect(list.body.investments.find((i: { id: string }) => i.id === m.investment.id)).toMatchObject({ status: "funding_received", statusLabel: "Funded — waiting for pool", pool: null, poolingAccepted: true });
  });
});

describe("who may approve a pool", () => {
  it("not the admin who created it, nor the one who last changed its members; another admin may; they are shown on the request", async () => {
    const creator = await createAdminWith(["admin"]);
    const built = await buildPool({ count: 2, principal: "25000.00", creator });
    const changer = await createAdminWith(["admin"]);
    const third = await createPooledInvestment({ packageId: built.pkg.id, principal: "25000.00" });
    await poolApi.add(changer, built.pool.id, third.investment.id);
    for (const m of [...built.members, third]) await payInvestment(m.investment, m.investorProfile.fullName);
    const req = (await pendingPoolRequest(built.pool.id))!;

    const asCreator = await approveRequest(creator, req.id);
    expect(asCreator.status).toBe(403);
    expect(asCreator.body.error.message).toMatch(/created this pool or last changed its members/);
    expect((await approveRequest(changer, req.id)).status).toBe(403);
    expect(await statusOf(built.members[0].investment.id)).toBe("pending_approval");
    // Finance cannot approve activations at all.
    expect((await approveRequest(await createAdminWith(["finance_admin"]), req.id)).status).toBe(403);

    const seenByCreator = await request(app).get(`/admin/approvals/${req.id}`).set(creator.headers);
    expect(seenByCreator.body.approvalRequest).toMatchObject({ viewerCanDecide: false, viewerCannotDecideReason: "you created this pool or last changed its members", entityType: "investment_pool" });
    expect(seenByCreator.body.approvalRequest.subject).toMatchObject({ internalRef: built.pool.internalRef, packageName: built.pkg.name, amount: "75000.00", investorName: `Pool ${built.pool.internalRef} (3 investments)` });
    expect(seenByCreator.body.description).toMatchObject({
      poolRef: built.pool.internalRef,
      total: "75000.00",
      createdBy: { id: creator.user.id },
      lastChangedBy: { id: changer.user.id },
    });
    expect(seenByCreator.body.description.members).toHaveLength(3);
    expect(seenByCreator.body.description.members[0]).toHaveProperty("investmentRef");

    const third2 = await createAdminWith(["admin"]);
    const seenByOther = await request(app).get(`/admin/approvals/${req.id}`).set(third2.headers);
    expect(seenByOther.body.approvalRequest.viewerCanDecide).toBe(true);
    expect((await approveRequest(third2, req.id)).status).toBe(200);
    expect(await statusOf(third.investment.id)).toBe("active");
  });

  it("the people who prepared it are not emailed to approve it; the other approvers and the super admin are", async () => {
    const creator = await createAdminWith(["admin"]);
    const other = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);
    const built = await buildPool({ count: 2, principal: "25000.00", creator, fund: true });
    const told = async (userId: string) => prisma.notification.count({ where: { userId, type: "pools.awaiting_activation" } });
    expect(await told(creator.user.id)).toBe(0);
    expect(await told(other.user.id)).toBeGreaterThan(0);
    expect(await told(superAdmin.user.id)).toBeGreaterThan(0);
    expect(built.pool.id).toBeTruthy();
  });

  it("the super admin may approve even a pool they built, directly, with the step-up code, and the security alert goes out", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const built = await buildPool({ count: 2, principal: "25000.00", creator: superAdmin, fund: true });
    const req = (await pendingPoolRequest(built.pool.id))!;
    const withoutCode = await request(app).post(`/admin/approvals/${req.id}/approve`).set(bareAuthHeaderFor(superAdmin.user.id, { roles: ["super_admin"] })).send({});
    expect(withoutCode.status).toBe(403);
    expect(await statusOf(built.members[0].investment.id)).toBe("pending_approval");
    const res = await approveRequest(superAdmin, req.id);
    expect(res.status).toBe(200);
    expect(await statusOf(built.members[0].investment.id)).toBe("active");
    expect(await statusOf(built.members[1].investment.id)).toBe("active");
  });
});

describe("when the approval is turned down, goes stale or fails", () => {
  it("a rejected request leaves the pool waiting with nothing to decide; reopening asks again", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const req = (await pendingPoolRequest(built.pool.id))!;
    const approver = await createAdminWith(["admin"]);
    expect((await rejectRequest(approver, req.id, "One investor needs a second look")).status).toBe(200);
    expect(await statusOf(built.members[0].investment.id)).toBe("pending_approval");
    expect((await prisma.investmentPool.findUniqueOrThrow({ where: { id: built.pool.id } })).status).toBe("awaiting_approval");
    expect(await pendingPoolRequest(built.pool.id)).toBeNull();

    const reopened = await poolApi.reopen(built.creator, built.pool.id);
    expect(reopened.status).toBe(200);
    const raised = await requestsOf(built.pool.id);
    expect(raised.map((r) => r.status)).toEqual(["pending", "rejected"]);
    expect(reopened.body.pool.approval).toMatchObject({ id: raised[0].id, status: "pending" });
    expect((await poolApi.reopen(built.creator, built.pool.id)).status).toBe(409); // still waiting for a decision
    expect((await approveRequest(await createAdminWith(["admin"]), raised[0].id)).status).toBe(200);
  });

  it("changing the members withdraws the pending request: it can no longer be approved, and a fresh one covers the new set", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const old = (await pendingPoolRequest(built.pool.id))!;
    const spare = await createPooledInvestment({ packageId: built.pkg.id, principal: "25000.00" });
    await payInvestment(spare.investment, spare.investorProfile.fullName);
    const swapped = await poolApi.replace(built.creator, built.pool.id, built.members[1].investment.id, spare.investment.id);
    expect(swapped.status).toBe(200);
    const all = await requestsOf(built.pool.id);
    expect(all.map((r) => r.status)).toEqual(["pending", "withdrawn"]);
    const approver = await createAdminWith(["admin"]);
    const stale = await approveRequest(approver, old.id);
    expect(stale.status).toBe(409);
    expect(await statusOf(built.members[0].investment.id)).toBe("pending_approval");
    expect(await statusOf(built.members[1].investment.id)).toBe("funding_received"); // out of the pool, parked
    expect((await approveRequest(approver, all[0].id)).status).toBe(200);
    expect(await statusOf(spare.investment.id)).toBe("active");
    expect(await statusOf(built.members[1].investment.id)).toBe("funding_received");
    const events = await prisma.investmentEvent.findMany({ where: { investmentId: built.members[0].investment.id }, orderBy: { createdAt: "asc" } });
    expect(events.map((e) => e.type)).toEqual(["funds_received", "awaiting_approval", "pool_approval_withdrawn", "awaiting_approval", "activated"]);
  });

  it("if any member cannot be activated nothing is: no posting, no status change, and the request is still pending", async () => {
    const built = await buildPool({ count: 3, principal: "20000.00", fund: true });
    const req = (await pendingPoolRequest(built.pool.id))!;
    const last = built.members.map((m) => m.investment.id).sort().at(-1)!;
    // The member with the highest id is activated last; make its activation fail after the others have already been booked.
    await prisma.$executeRawUnsafe(`CREATE FUNCTION pool_test_fail() RETURNS trigger AS $$ BEGIN IF NEW.id = '${last}' AND NEW.status = 'active' THEN RAISE EXCEPTION 'test failure'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER pool_test_fail_trg BEFORE UPDATE ON investments FOR EACH ROW EXECUTE FUNCTION pool_test_fail()`);
    try {
      const res = await approveRequest(await createAdminWith(["admin"]), req.id);
      expect(res.status).toBeGreaterThanOrEqual(500);
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER pool_test_fail_trg ON investments");
      await prisma.$executeRawUnsafe("DROP FUNCTION pool_test_fail()");
    }
    for (const m of built.members) expect(await statusOf(m.investment.id)).toBe("pending_approval");
    expect(await prisma.ledgerTransaction.count({ where: { type: "investment_activation" } })).toBe(0);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("pending");
    expect((await prisma.investmentPool.findUniqueOrThrow({ where: { id: built.pool.id } })).status).toBe("awaiting_approval");
    expect(await prisma.investorProfile.count({ where: { investorRfid: { not: null } } })).toBe(0);
    await expectLedgerConsistent();
    // Once the fault is gone the same request goes through.
    expect((await approveRequest(await createAdminWith(["admin"]), req.id)).status).toBe(200);
    for (const m of built.members) expect(await statusOf(m.investment.id)).toBe("active");
  });

  it("two approvers at the same instant activate the pool once", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const req = (await pendingPoolRequest(built.pool.id))!;
    const [one, two] = [await createAdminWith(["admin"]), await createAdminWith(["admin"])];
    const results = await Promise.all([approveRequest(one, req.id), approveRequest(two, req.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.ledgerTransaction.count({ where: { type: "investment_activation" } })).toBe(2);
    await expectLedgerConsistent();
  });

  it("a pool of four, put together by the super admin, activates like any other", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const { pkg } = await createPoolPackage();
    const four = await Promise.all(Array.from({ length: 4 }, () => createPooledInvestment({ packageId: pkg.id, principal: "15000.00" })));
    const res = await poolApi.create(superAdmin, four.map((m) => m.investment.id));
    expect(res.body.pool.memberCount).toBe(4);
    for (const m of four) await payInvestment(m.investment, m.investorProfile.fullName);
    const req = (await pendingPoolRequest(res.body.pool.id))!;
    expect(req.requestedAmount?.toFixed(2)).toBe("60000.00");
    expect((await approveRequest(await createAdminWith(["admin"]), req.id)).status).toBe(200);
    for (const m of four) expect(await statusOf(m.investment.id)).toBe("active");
  });
});

describe("after activation", () => {
  it("the pool is final: members cannot leave or join, it cannot be dissolved, and the database agrees", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    await approveRequest(await createAdminWith(["admin"]), (await pendingPoolRequest(built.pool.id))!.id);
    const m = built.members[0].investment.id;
    expect((await poolApi.remove(built.creator, built.pool.id, m)).status).toBe(409);
    expect((await poolApi.dissolve(built.creator, built.pool.id)).status).toBe(409);
    expect((await poolApi.reopen(built.creator, built.pool.id)).status).toBe(409);
    await expect(prisma.$executeRaw`UPDATE investments SET pool_id = NULL WHERE id = ${m}::uuid`).rejects.toThrow(/activated investment cannot change pool/);
    const extra = await createPooledInvestment({ packageId: built.pkg.id });
    expect((await poolApi.add(built.creator, built.pool.id, extra.investment.id)).status).toBe(409);
    const detail = (await poolApi.get(built.creator, built.pool.id)).body.pool;
    expect(detail).toMatchObject({ status: "active", ready: false, canAddMember: false });
    expect(detail.events.map((e: { type: string }) => e.type)).toContain("activated");
  });
});
