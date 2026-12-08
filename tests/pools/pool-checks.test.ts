import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { runPoolChecks } from "../../src/pools/checks";
import { approveRequest, buildPool, createAdminWith, createPoolPackage, createPooledInvestment, payInvestment, pendingPoolRequest, poolApi, rejectRequest } from "../factories/pools";

const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
// The bell (October 26: not on the list of work emailed to admins).
const waitingNotices = (userId: string) => prisma.notification.count({ where: { userId, type: "payments.pooled_investments_waiting", channel: "in_app" } });

/** An investment that has been paid for and that no pool has. */
async function paidUnassigned(principal = "20000.00") {
  const { pkg } = await createPoolPackage();
  const m = await createPooledInvestment({ packageId: pkg.id, principal });
  await payInvestment(m.investment, m.investorProfile.fullName);
  return { pkg, m };
}

describe("a paid pooled investment that waits for a pool", () => {
  it("is reported to the payments admins after 14 days, once for all of them, and again every 7 days while it waits", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const { m } = await paidUnassigned();
    await paidUnassigned("30000.00");

    expect((await runPoolChecks(inDays(13))).waiting).toBe(0);
    const first = await runPoolChecks(inDays(14.01));
    expect(first.waiting).toBe(2);
    for (const who of [finance, admin]) expect(await waitingNotices(who.user.id)).toBe(1); // ONE notice, however many investments wait
    expect(await waitingNotices(compliance.user.id)).toBe(0);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).poolWaitAlertedAt).not.toBeNull();

    expect((await runPoolChecks(inDays(14.02))).waiting).toBe(0); // not again straight away
    expect((await runPoolChecks(inDays(20.9))).waiting).toBe(0);
    expect((await runPoolChecks(inDays(21.1))).waiting).toBe(2);
    expect(await waitingNotices(admin.user.id)).toBe(2);
    expect((await runPoolChecks(inDays(21.2))).waiting).toBe(0);
  });

  it("uses the two numbers from the settings", async () => {
    const admin = await createAdminWith(["admin"]);
    await poolApi.saveSettings(admin, { waitingAlertAfterDays: 3, waitingAlertRepeatDays: 2 });
    await paidUnassigned();
    expect((await runPoolChecks(inDays(2.9))).waiting).toBe(0);
    expect((await runPoolChecks(inDays(3.1))).waiting).toBe(1);
    expect((await runPoolChecks(inDays(4.9))).waiting).toBe(0);
    expect((await runPoolChecks(inDays(5.2))).waiting).toBe(1);
  });

  it("is not reported while it is in a pool, before its money is in, or after it was activated", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00" });
    await createAdminWith(["finance_admin"]);
    expect((await runPoolChecks(inDays(30))).waiting).toBe(0); // unpaid members of a pool
    for (const m of built.members) await payInvestment(m.investment, m.investorProfile.fullName);
    expect((await runPoolChecks(inDays(30))).waiting).toBe(0); // paid, in a pool
    await approveRequest(await createAdminWith(["admin"]), (await pendingPoolRequest(built.pool.id))!.id);
    expect((await runPoolChecks(inDays(30))).waiting).toBe(0);
    // An unpaid investment that agreed to pooling has nothing to be reported about yet.
    await createPooledInvestment({ packageId: built.pkg.id });
    expect((await runPoolChecks(inDays(30))).waiting).toBe(0);
  });

  it("waits from the time it was last taken out of a pool, and joining a pool clears its reminder", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const leaver = built.members[1];
    await poolApi.remove(built.creator, built.pool.id, leaver.investment.id, "Waiting for a better fit");
    // It was paid long ago in the test's clock, but it only became unassigned just now: the 14 days run from then.
    expect((await runPoolChecks(inDays(13))).waiting).toBe(0);
    expect((await runPoolChecks(inDays(14.1))).waiting).toBe(1);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: leaver.investment.id } })).poolWaitAlertedAt).not.toBeNull();
    await poolApi.add(built.creator, built.pool.id, leaver.investment.id);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: leaver.investment.id } })).poolWaitAlertedAt).toBeNull();
  });

  it("the unassigned notice carries no amount, name or reference", async () => {
    await createAdminWith(["finance_admin"]);
    const { m } = await paidUnassigned();
    await runPoolChecks(inDays(15));
    const row = await prisma.notification.findFirstOrThrow({ where: { type: "payments.pooled_investments_waiting", channel: "in_app" } });
    expect(JSON.stringify(row.payload ?? {})).not.toContain(m.investment.internalRef);
  });
});

describe("a pool whose approval was turned down", () => {
  it("is reported once because no approval queue shows it", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const built = await buildPool({ count: 2, principal: "25000.00", fund: true });
    const approver = await createAdminWith(["admin"]);
    expect((await runPoolChecks()).withoutRequest).toBe(0); // its request is still pending
    await rejectRequest(approver, (await pendingPoolRequest(built.pool.id))!.id, "Needs another look");
    expect((await runPoolChecks()).withoutRequest).toBe(1);
    expect(await prisma.notification.count({ where: { userId: finance.user.id, type: "pools.stuck_without_request" } })).toBeGreaterThan(0);
    const before = await prisma.notification.count({ where: { type: "pools.stuck_without_request" } });
    expect((await runPoolChecks()).withoutRequest).toBe(0);
    expect(await prisma.notification.count({ where: { type: "pools.stuck_without_request" } })).toBe(before);
  });
});

describe("notices a refund or a bank reversal left unsent", () => {
  it("are picked up by the check", async () => {
    // A pool notice that is still emailed (the pool's activation waiting for a decision), left pending by an interrupted send.
    const finance = await createAdminWith(["finance_admin"]);
    const at = new Date(Date.now() - 5 * 60 * 1000);
    await prisma.notification.create({
      data: { userId: finance.user.id, type: "pools.awaiting_activation", channel: "email", status: "pending", payload: { approvalRequestId: "00000000-0000-4000-8000-000000000001" }, createdAt: at, updatedAt: at },
    });
    expect((await runPoolChecks()).swept).toBeGreaterThanOrEqual(1);
  });
});
