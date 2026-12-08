import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { dispatchNotification } from "../../src/notifications/dispatch";
import { notify, notifyMany } from "../../src/notifications/service";
import { verifyUnsubscribeToken } from "../../src/notifications/unsubscribe";
import { ADMIN_IMMEDIATE_EMAILS_PER_HOUR, INVESTOR_UPDATE_EMAILS_PER_DAY } from "../../src/config/constants";
import { env } from "../../src/config/env";
import { createAdmin, createUser } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { sentEmails } from "../helpers/mailer";

// How an email row is sent once written (notifications/dispatch.ts): the October 26 rules on top of the existing send-or-skip core
// (tests/notifications/dispatch.test.ts).

async function emailRowsOf(userId: string) {
  return prisma.notification.findMany({ where: { userId, channel: "email" }, orderBy: { createdAt: "asc" } });
}

async function notifyAndSend(type: Parameters<typeof notify>[1]["type"], userId: string, payload?: Record<string, unknown>) {
  const { notificationIds } = await prisma.$transaction((tx) => notify(tx, { type, userId, payload }));
  for (const id of notificationIds) await dispatchNotification(id);
  return notificationIds;
}

async function investmentOf(investorProfileId: string) {
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  return createTestInvestment({ investorId: investorProfileId, packageId: pkg.package.id, status: "active" });
}

async function setPreference(userId: string, data: { investorUpdatesEmail?: boolean; adminEmailDelivery?: "immediate" | "daily_digest" }) {
  const now = new Date();
  await prisma.notificationPreference.upsert({ where: { userId }, create: { userId, ...data, createdAt: now, updatedAt: now }, update: data });
}

describe("investor emails", () => {
  it("an update email greets by first name, names the investor's own investment by reference, and carries a one-click unsubscribe", async () => {
    const { user, investorProfile } = await createUser({ fullName: "Amira Khan" });
    const investment = await investmentOf(investorProfile.id);

    await notifyAndSend("investment.activated", user.id, { investmentId: investment.id });

    expect(sentEmails).toHaveLength(1);
    const [email] = sentEmails;
    expect(email.to).toBe(user.email);
    expect(email.body).toContain("Hello Amira,");
    expect(email.body).not.toContain("Khan");
    expect(email.body).toContain(`There's an update on your investment ${investment.internalRef}. Sign in to see it.`);
    expect(email.body).not.toContain(investment.principal.toString());
    expect(email.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const oneClick = /^<(.+)>$/.exec(email.headers!["List-Unsubscribe"])![1];
    expect(oneClick.startsWith(`${env.API_PUBLIC_URL}/email/unsubscribe/one-click?token=`)).toBe(true);
    expect(verifyUnsubscribeToken(decodeURIComponent(new URL(oneClick).searchParams.get("token")!))).toBe(user.id);
    expect(email.body).toContain(`${env.PORTAL_URL}/unsubscribe?token=`);
    expect((await emailRowsOf(user.id))[0].status).toBe("sent");
  });

  it("never names another investor's investment", async () => {
    const { user } = await createUser();
    const other = await createUser();
    const theirs = await investmentOf(other.investorProfile.id);

    await notifyAndSend("investment.funds_received", user.id, { investmentId: theirs.id });

    expect(sentEmails[0].body).not.toContain(theirs.internalRef);
    expect(sentEmails[0].body).toContain("one of your investments");
  });

  it("an investor who turned update emails off gets none (the bell still has it), but security emails still arrive", async () => {
    const { user } = await createUser();
    await setPreference(user.id, { investorUpdatesEmail: false });

    await notifyAndSend("kyc.approved", user.id, { kycId: "00000000-0000-4000-8000-000000000001" });
    await notifyAndSend("investor.bank_details_changed", user.id);

    expect(sentEmails.map((e) => e.subject)).toEqual(["The bank details for your Investment Portal payouts were changed"]);
    expect(sentEmails[0].headers).toBeUndefined();
    const rows = await emailRowsOf(user.id);
    expect(rows.map((r) => [r.type, r.status])).toEqual([["kyc.approved", "skipped"], ["investor.bank_details_changed", "sent"]]);
    expect(rows[0].lastError).toBe("Not sent: the recipient turned update emails off");
    expect(await prisma.notification.count({ where: { userId: user.id, type: "kyc.approved", channel: "in_app" } })).toBe(1);
  });

  it("a closed account is sent nothing but the closing notice itself", async () => {
    const { user } = await createUser({ status: "closed" });
    await notifyAndSend("investor.payout_paid", user.id, { investmentId: "00000000-0000-4000-8000-000000000001" });
    await notifyAndSend("investor.account_closed", user.id, { requestId: "00000000-0000-4000-8000-000000000002" });
    expect(sentEmails.map((e) => e.subject)).toEqual(["Your Investment Portal account has been closed"]);
  });

  it("the same update about the same record moments later is skipped; one about another record is sent", async () => {
    const { user } = await createUser();
    const a = { investmentId: "00000000-0000-4000-8000-00000000000a" };
    const b = { investmentId: "00000000-0000-4000-8000-00000000000b" };
    await notifyAndSend("investor.payout_paid", user.id, a);
    await notifyAndSend("investor.payout_paid", user.id, a);
    await notifyAndSend("investor.payout_paid", user.id, b);
    expect(sentEmails).toHaveLength(2);
    expect((await emailRowsOf(user.id)).map((r) => r.status)).toEqual(["sent", "skipped", "sent"]);
  });

  it("past the daily cap the update is skipped; security emails are never capped", async () => {
    const { user } = await createUser();
    const now = new Date();
    await prisma.notification.createMany({
      data: Array.from({ length: INVESTOR_UPDATE_EMAILS_PER_DAY }, (_, n) => ({
        userId: user.id, type: "investor.payout_paid", channel: "email" as const, status: "sent" as const, sentAt: now,
        payload: { investmentId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` }, createdAt: now, updatedAt: now,
      })),
    });

    await notifyAndSend("investment.activated", user.id, { investmentId: "00000000-0000-4000-8000-0000000000ff" });
    await notifyAndSend("investor.bank_details_changed", user.id);

    expect(sentEmails.map((e) => e.subject)).toEqual(["The bank details for your Investment Portal payouts were changed"]);
    const capped = await prisma.notification.findFirstOrThrow({ where: { userId: user.id, type: "investment.activated", channel: "email" } });
    expect(capped).toMatchObject({ status: "skipped", lastError: "Not sent: the daily limit of update emails was reached" });
  });
});

describe("admin emails", () => {
  it("a work email for an admin who chose the digest waits for it and is never queued; an alert is still sent at once", async () => {
    const { user: digestAdmin } = await createAdmin();
    const { user: immediateAdmin } = await createAdmin();
    await setPreference(digestAdmin.id, { adminEmailDelivery: "daily_digest" });

    const work = await prisma.$transaction((tx) => notifyMany(tx, { type: "tickets.created", userIds: [digestAdmin.id, immediateAdmin.id], payload: { ticketId: "00000000-0000-4000-8000-000000000001" } }));
    expect(work.notificationIds).toHaveLength(1);
    expect((await emailRowsOf(digestAdmin.id)).map((r) => r.status)).toEqual(["awaiting_digest"]);
    expect((await emailRowsOf(immediateAdmin.id)).map((r) => r.status)).toEqual(["pending"]);
    // The bell is the same for both.
    expect(await prisma.notification.count({ where: { type: "tickets.created", channel: "in_app" } })).toBe(2);

    const alert = await prisma.$transaction((tx) => notifyMany(tx, { type: "payments.payout_failed", userIds: [digestAdmin.id] }));
    expect(alert.notificationIds).toHaveLength(1);
    await dispatchNotification(alert.notificationIds[0]);
    expect(sentEmails.map((e) => e.to)).toEqual([digestAdmin.email]);
  });

  it("past the hourly cap a work email waits for the digest instead of being dropped; alerts are not capped", async () => {
    const { user } = await createAdmin();
    const now = new Date();
    await prisma.notification.createMany({
      data: Array.from({ length: ADMIN_IMMEDIATE_EMAILS_PER_HOUR }, (_, n) => ({
        userId: user.id, type: "tickets.created", channel: "email" as const, status: "sent" as const, sentAt: now,
        payload: { ticketId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` }, createdAt: now, updatedAt: now,
      })),
    });

    const work = await prisma.$transaction((tx) => notifyMany(tx, { type: "kyc.case_awaiting_review", userIds: [user.id], payload: { kycId: "00000000-0000-4000-8000-0000000000ff" } }));
    await dispatchNotification(work.notificationIds[0]);
    expect(sentEmails).toHaveLength(0);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: work.notificationIds[0] } })).status).toBe("awaiting_digest");

    const alert = await prisma.$transaction((tx) => notifyMany(tx, { type: "payments.stuck_webhook_event", userIds: [user.id] }));
    await dispatchNotification(alert.notificationIds[0]);
    expect(sentEmails).toHaveLength(1);
  });

  it("a bell-only admin event writes no email at all", async () => {
    const { user } = await createAdmin();
    const result = await prisma.$transaction((tx) => notifyMany(tx, { type: "maturity.approaching", userIds: [user.id], payload: { investmentId: "00000000-0000-4000-8000-000000000001" } }));
    expect(result.notificationIds).toEqual([]);
    expect(await emailRowsOf(user.id)).toEqual([]);
    expect(await prisma.notification.count({ where: { userId: user.id, channel: "in_app" } })).toBe(1);
  });
});
