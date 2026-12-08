import { prisma } from "../lib/prisma";
import { sendEmail } from "../lib/mailer";
import { notificationSkipFor } from "../lib/emailDelivery";
import { logger } from "../lib/logger";
import { EmailContext, renderNotificationEmail } from "./templates";
import { EmailKind, emailTypesOfKind, ruleFor } from "./rules";
import { readPreferences } from "./preferences";
import { unsubscribeLinks } from "./unsubscribe";
import { ADMIN_IMMEDIATE_EMAILS_PER_HOUR, EMAIL_DEDUPE_WINDOW_MINUTES, INVESTOR_UPDATE_EMAILS_PER_DAY, NOTIFICATION_MAX_ATTEMPTS } from "../config/constants";
import { NotificationChannel, NotificationStatus, Prisma, type Notification } from "../generated/prisma/client";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/** The same email (person, event, and the same payload: the record it is about) already sent within the de-duplication window. */
async function isRepeat(n: Notification): Promise<boolean> {
  const earlier = await prisma.notification.findFirst({
    where: {
      id: { not: n.id },
      userId: n.userId,
      type: n.type,
      channel: NotificationChannel.email,
      status: NotificationStatus.sent,
      sentAt: { gte: minutesAgo(EMAIL_DEDUPE_WINDOW_MINUTES) },
      payload: n.payload === null ? { equals: Prisma.DbNull } : { equals: n.payload as Prisma.InputJsonValue },
    },
    select: { id: true },
  });
  return earlier !== null;
}

/** How many emails of this kind the person was sent in the last `minutes` (the caps). */
async function sentRecently(userId: string, kind: EmailKind, minutes: number): Promise<number> {
  return prisma.notification.count({
    where: { userId, channel: NotificationChannel.email, status: NotificationStatus.sent, type: { in: emailTypesOfKind(kind) }, sentAt: { gte: minutesAgo(minutes) } },
  });
}

/**
 * What an investor email may say about its reader, read here for the recipient alone (never from the payload): the first name, the
 * reference of the investment the payload names ONLY when that investment is theirs, and on an update email the links that turn
 * update emails off (the footer, and the List-Unsubscribe header for a mail client's one-click button).
 */
async function investorContext(n: Notification, isUpdate: boolean): Promise<{ email: EmailContext; headers?: Record<string, string> }> {
  const investmentId = (n.payload as Record<string, unknown> | null)?.investmentId;
  const [profile, investment] = await Promise.all([
    prisma.investorProfile.findUnique({ where: { userId: n.userId }, select: { fullName: true } }),
    typeof investmentId === "string" && /^[0-9a-f-]{36}$/i.test(investmentId)
      ? prisma.investment.findFirst({ where: { id: investmentId, investor: { userId: n.userId } }, select: { internalRef: true } })
      : Promise.resolve(null),
  ]);
  const links = isUpdate ? unsubscribeLinks(n.userId) : null;
  return {
    email: { firstName: profile?.fullName ?? null, investmentRef: investment?.internalRef ?? null, unsubscribeUrl: links?.pageUrl ?? null },
    headers: links ? { "List-Unsubscribe": `<${links.oneClickUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : undefined,
  };
}

// The actual send-or-skip logic for one notification row — called by the BullMQ worker
// (jobs/notificationWorker.ts) as its job processor, and callable directly (used by tests to
// exercise retry/idempotency deterministically, without needing real queue timing).
//
// Idempotent: the very first thing this does is check whether the row is already `sent` and,
// if so, returns without calling the mailer again. This is what protects against a duplicate
// send if the same job is redelivered (e.g. the worker process crashed after sendEmail
// succeeded but before it could ack the job) — BullMQ's at-least-once delivery means that
// redelivery is a real possibility, not a hypothetical.
//
// The notification row's own `attempts` column is the authority on "how many times has this
// been tried" and "have we given up" — NOT BullMQ's job.attemptsMade/job.opts.attempts. This
// keeps the bounded-retry/record-of-failure guarantee correct even if this function is ever
// called from somewhere other than the BullMQ processor (as the tests do), and even if the
// BullMQ job options were misconfigured — the DB is the single source of truth for "did this
// eventually fail for good." Once attempts reaches NOTIFICATION_MAX_ATTEMPTS, this stops
// throwing (so BullMQ does not keep retrying a job that's already given up), but the failure
// record (status="failed", lastError, attempts) persists permanently — a bounced email does
// not disappear silently.
export async function dispatchNotification(notificationId: string): Promise<void> {
  const notification = await prisma.notification.findUnique({ where: { id: notificationId } });
  if (!notification) {
    // Never happens in practice (nothing deletes notification rows) — defensive, not a retry
    // target, since there is nothing a retry could recover.
    console.warn(`[notifications] dispatch: notification not found, skipping`);
    return;
  }

  // Terminal states — "sent" (already delivered; a redelivered/retried job must not send
  // twice) and "failed" (attempts already exhausted; a bounced email's record must stay put,
  // not silently reopen for another round of sends the next time something calls this). Only
  // "pending" is actionable.
  if (notification.status !== NotificationStatus.pending) {
    return;
  }

  if (notification.channel !== NotificationChannel.email) {
    // Only email is sent. An in-app row is complete when written and never queued; a future push
    // channel adds its own sender and a branch here, without changing this function's
    // signature or the queue/service API around it.
    console.warn(`[notifications] dispatch: channel not implemented, skipping`);
    return;
  }

  // The rules table is the policy. A row written before a rule changed (an investor update that used to be emailed, a retired
  // event) that is still waiting must not go out now: it is closed with a plain reason instead of being sent.
  const rule = ruleFor(notification.type);
  if (!rule?.channels.includes(NotificationChannel.email)) {
    await prisma.notification.update({
      where: { id: notificationId },
      data: { status: NotificationStatus.failed, lastError: "Not sent: this notification is no longer sent by email", updatedAt: new Date() },
    });
    return;
  }

  const user = await prisma.user.findUnique({ where: { id: notification.userId } });
  if (!user) {
    console.warn(`[notifications] dispatch: recipient not found, skipping`);
    return;
  }

  // Deliberately not sent (the bell still has it): the reason is the row's record, and nothing is retried.
  const skip = (reason: string) =>
    prisma.notification.update({ where: { id: notificationId }, data: { status: NotificationStatus.skipped, lastError: `Not sent: ${reason}`, updatedAt: new Date() } });

  // First, so a row for an address this server may not mail (EMAIL_ALLOWED_RECIPIENTS, a reserved test domain) is never held for a
  // digest or counted against a cap. The mailer refuses it too; this is what records it as skipped rather than sent. Never the address.
  const recipientSkip = notificationSkipFor(user.email);
  if (recipientSkip) {
    logger.info({ type: notification.type }, `[notifications] not sent: ${recipientSkip.log}`);
    await skip(recipientSkip.reason);
    return;
  }
  if (rule.audience === "investor" && user.status === "closed" && notification.type !== "investor.account_closed") {
    await skip("the account is closed");
    return;
  }
  if (rule.email === "update" && !(await readPreferences(user.id)).investorUpdatesEmail) {
    await skip("the recipient turned update emails off");
    return;
  }
  if ((rule.email === "update" || rule.email === "work") && (await isRepeat(notification))) {
    await skip("the same email was sent a moment ago");
    return;
  }
  if (rule.email === "update" && (await sentRecently(user.id, "update", 24 * 60)) >= INVESTOR_UPDATE_EMAILS_PER_DAY) {
    await skip("the daily limit of update emails was reached");
    return;
  }
  if (rule.email === "work" && (await sentRecently(user.id, "work", 60)) >= ADMIN_IMMEDIATE_EMAILS_PER_HOUR) {
    // Over the hourly limit: this one waits for the admin's next daily digest instead of being dropped.
    await prisma.notification.update({ where: { id: notificationId }, data: { status: NotificationStatus.awaiting_digest, updatedAt: new Date() } });
    return;
  }

  const context = rule.audience === "investor" ? await investorContext(notification, rule.email === "update") : undefined;
  const rendered = renderNotificationEmail(notification.type, notification.payload, context?.email);

  try {
    await sendEmail(user.email, rendered.subject, rendered.text, rendered.html, context?.headers);
    await prisma.notification.update({
      where: { id: notificationId },
      data: {
        status: NotificationStatus.sent,
        sentAt: new Date(),
        attempts: notification.attempts + 1,
        lastError: null,
        updatedAt: new Date(),
      },
    });
  } catch (err) {
    const attempts = notification.attempts + 1;
    const message = err instanceof Error ? err.message : "Unknown send failure";
    const exhausted = attempts >= NOTIFICATION_MAX_ATTEMPTS;

    await prisma.notification.update({
      where: { id: notificationId },
      data: {
        attempts,
        lastError: message,
        status: exhausted ? NotificationStatus.failed : NotificationStatus.pending,
        updatedAt: new Date(),
      },
    });

    if (!exhausted) {
      throw err; // let BullMQ schedule the next retry
    }
    // Attempts exhausted — deliberately swallow rather than rethrow, so BullMQ marks the job
    // complete instead of retrying a cause that's already been recorded as a permanent
    // failure. The notification row (status="failed") is the durable record.
  }
}
