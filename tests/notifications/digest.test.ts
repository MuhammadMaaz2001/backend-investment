import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { runAdminDigests } from "../../src/notifications/digest";
import { NOTIFICATION_MAX_ATTEMPTS } from "../../src/config/constants";
import { env } from "../../src/config/env";
import { createAdmin } from "../factories/users";
import { failNextSends, sentEmails } from "../helpers/mailer";

// The admins' daily digest (notifications/digest.ts): one email per admin per day listing the work emails held for it.

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DAY = 24 * 60 * 60 * 1000;

async function waiting(userId: string, type: string, payload: Record<string, unknown>, createdAt = new Date(Date.now() - 60_000)) {
  return prisma.notification.create({ data: { userId, type, channel: "email", status: "awaiting_digest", payload, createdAt, updatedAt: createdAt } });
}

describe("the admins' daily digest", () => {
  it("sends each admin one email listing what waited, marks it all sent, and a second run sends nothing", async () => {
    const { user: a } = await createAdmin();
    const { user: b } = await createAdmin();
    await waiting(a.id, "tickets.created", { ticketId: id(1) });
    await waiting(a.id, "kyc.case_awaiting_review", { kycId: id(2) });
    await waiting(b.id, "early_exit.requested", { investmentId: id(3) });

    const result = await runAdminDigests();
    expect(result).toEqual({ built: 2, sent: 2, failed: 0, retrying: 0 });
    expect(sentEmails.map((e) => e.to).sort()).toEqual([a.email, b.email].sort());
    const toA = sentEmails.find((e) => e.to === a.email)!;
    expect(toA.subject).toBe("Investment Portal: 2 items waiting for you");
    expect(toA.body).toContain(`${env.ADMIN_PORTAL_URL}/support?ticketId=${id(1)}`);
    expect(toA.body).toContain(`${env.ADMIN_PORTAL_URL}/compliance/${id(2)}`);

    const digests = await prisma.notificationDigest.findMany({ orderBy: { itemCount: "desc" } });
    expect(digests.map((d) => [d.userId, d.status, d.itemCount])).toEqual([[a.id, "sent", 2], [b.id, "sent", 1]]);
    expect(await prisma.notification.count({ where: { status: "sent", digestId: { not: null } } })).toBe(3);

    expect(await runAdminDigests()).toEqual({ built: 0, sent: 0, failed: 0, retrying: 0 });
    expect(sentEmails).toHaveLength(2);
  });

  it("with nothing waiting it makes no digest and sends no email", async () => {
    await createAdmin();
    expect(await runAdminDigests()).toEqual({ built: 0, sent: 0, failed: 0, retrying: 0 });
    expect(sentEmails).toHaveLength(0);
    expect(await prisma.notificationDigest.count()).toBe(0);
  });

  it("drops an approval request no longer waiting; closes a type no longer emailed as work; with nothing left, sends nothing", async () => {
    const { user } = await createAdmin();
    const gone = await waiting(user.id, "approvals.request_raised", { approvalRequestId: id(9) });
    const retired = await waiting(user.id, "maturity.approaching", { investmentId: id(8) });

    expect((await runAdminDigests()).built).toBe(0);
    expect(sentEmails).toHaveLength(0);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: gone.id } })).toMatchObject({ status: "skipped", lastError: "Not sent: no longer waiting for a decision", digestId: null });
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: retired.id } })).status).toBe("failed");
  });

  it("what arrives after a day's digest went out waits for the next day's", async () => {
    const { user } = await createAdmin();
    await waiting(user.id, "tickets.created", { ticketId: id(1) });
    const today = new Date();
    await runAdminDigests(today);

    const later = await waiting(user.id, "tickets.investor_replied", { ticketId: id(2) }, new Date(today.getTime() + 1_000));
    await runAdminDigests(new Date(today.getTime() + 2_000));
    expect(sentEmails).toHaveLength(1);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: later.id } })).status).toBe("awaiting_digest");

    // The next run (a day later; a missed day would be the same) carries it.
    await runAdminDigests(new Date(today.getTime() + DAY));
    expect(sentEmails).toHaveLength(2);
    expect(await prisma.notificationDigest.count({ where: { userId: user.id, status: "sent" } })).toBe(2);
  });

  it("a failed send is retried by the next run; after the last attempt the digest and its items are failed", async () => {
    const { user } = await createAdmin();
    const row = await waiting(user.id, "tickets.created", { ticketId: id(1) });

    failNextSends(1, "Provider down");
    await expect(runAdminDigests()).rejects.toThrow(/will be retried/);
    expect(await prisma.notificationDigest.findFirstOrThrow()).toMatchObject({ status: "pending", attempts: 1, lastError: "Provider down" });
    await runAdminDigests();
    expect(sentEmails).toHaveLength(1);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("sent");

    const { user: other } = await createAdmin();
    const lost = await waiting(other.id, "tickets.created", { ticketId: id(2) });
    failNextSends(NOTIFICATION_MAX_ATTEMPTS, "Provider down");
    for (let n = 1; n < NOTIFICATION_MAX_ATTEMPTS; n += 1) await expect(runAdminDigests()).rejects.toThrow();
    expect((await runAdminDigests()).failed).toBe(1);
    expect(await prisma.notificationDigest.findFirstOrThrow({ where: { userId: other.id } })).toMatchObject({ status: "failed", attempts: NOTIFICATION_MAX_ATTEMPTS });
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: lost.id } })).status).toBe("failed");
  });

  it("the database refuses an empty digest and a digest on a bell row", async () => {
    const { user } = await createAdmin();
    const now = new Date();
    await expect(prisma.notificationDigest.create({ data: { userId: user.id, digestDate: now, itemCount: 0, createdAt: now, updatedAt: now } })).rejects.toThrow();
    const digest = await prisma.notificationDigest.create({ data: { userId: user.id, digestDate: now, itemCount: 1, createdAt: now, updatedAt: now } });
    await expect(
      prisma.notification.create({ data: { userId: user.id, type: "tickets.created", channel: "in_app", status: "sent", digestId: digest.id, createdAt: now, updatedAt: now } }),
    ).rejects.toThrow();
  });
});
