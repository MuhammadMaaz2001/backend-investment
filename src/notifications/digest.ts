import { randomUUID } from "node:crypto";
import { NotificationDigestStatus, NotificationStatus } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { sendEmail } from "../lib/mailer";
import { logger } from "../lib/logger";
import { notificationSkipFor } from "../lib/emailDelivery";
import { ADMIN_DIGEST_MAX_LINES, NOTIFICATION_MAX_ATTEMPTS } from "../config/constants";
import { renderAdminDigest } from "./templates";
import { ruleFor } from "./rules";

/**
 * The admins' daily digest (October 26 decision): an admin who chose it gets ONE email a day listing the work that waited for them,
 * instead of one email per item. Their work emails are written `awaiting_digest` (notifications/service.ts) and wait here.
 *
 * Run by the daily job (jobs/notificationDigest.ts, ADMIN_DIGEST_CRON_UTC). Two steps, each safe to repeat:
 *  1. Build: per admin, the rows waiting from before this run go into that admin's digest for today (one per admin per day, a unique
 *     index). An approval request already decided or withdrawn is dropped (`skipped`: no longer waiting); a type no longer emailed as
 *     work is closed (`failed`, as dispatch does). Nothing left: no digest, no email. Today's digest already sent: the rows wait for
 *     tomorrow's. A missed day needs nothing: the rows simply wait for the next run.
 *  2. Send: every digest still `pending` is sent once; on success it and its rows are `sent`. A failed send is retried (the job runs
 *     again) up to NOTIFICATION_MAX_ATTEMPTS, then the digest and its rows are `failed`.
 * The bell already has every item: the digest is only the email.
 */

const NO_LONGER_WAITING = "Not sent: no longer waiting for a decision";
const NO_LONGER_EMAILED = "Not sent: this notification is no longer sent by email";

const utcDay = (at: Date) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

interface WaitingRow {
  id: string;
  type: string;
  payload: unknown;
}

async function buildDigestFor(userId: string, cutoff: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<WaitingRow[]>`
      SELECT id, type, payload FROM notifications
      WHERE user_id = ${userId}::uuid AND status = 'awaiting_digest' AND digest_id IS NULL AND created_at < ${cutoff}
      ORDER BY created_at, id FOR UPDATE`;
    if (rows.length === 0) return false;

    // An admin this server may not mail (EMAIL_ALLOWED_RECIPIENTS, a reserved test domain) gets no digest: every waiting row is skipped.
    // Never the address in the log.
    const recipient = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
    const recipientSkip = recipient ? notificationSkipFor(recipient.email) : null;
    if (recipientSkip) {
      await tx.notification.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { status: NotificationStatus.skipped, lastError: `Not sent: ${recipientSkip.reason}`, updatedAt: new Date() },
      });
      logger.info({ items: rows.length }, `[notifications] digest not built: ${recipientSkip.log}`);
      return false;
    }

    const notWork = rows.filter((r) => ruleFor(r.type)?.email !== "work");
    const requestIds = rows
      .filter((r) => !notWork.includes(r))
      .map((r) => (r.payload as Record<string, unknown> | null)?.approvalRequestId)
      .filter((id): id is string => typeof id === "string");
    const pending = new Set(
      requestIds.length > 0 ? (await tx.approvalRequest.findMany({ where: { id: { in: requestIds }, status: "pending" }, select: { id: true } })).map((r) => r.id) : [],
    );
    const decided = rows.filter((r) => {
      const id = (r.payload as Record<string, unknown> | null)?.approvalRequestId;
      return !notWork.includes(r) && typeof id === "string" && !pending.has(id);
    });
    const live = rows.filter((r) => !notWork.includes(r) && !decided.includes(r));

    const now = new Date();
    if (notWork.length > 0) {
      await tx.notification.updateMany({ where: { id: { in: notWork.map((r) => r.id) } }, data: { status: NotificationStatus.failed, lastError: NO_LONGER_EMAILED, updatedAt: now } });
    }
    if (decided.length > 0) {
      await tx.notification.updateMany({ where: { id: { in: decided.map((r) => r.id) } }, data: { status: NotificationStatus.skipped, lastError: NO_LONGER_WAITING, updatedAt: now } });
    }
    if (live.length === 0) return false;

    const digestDate = utcDay(cutoff);
    await tx.notificationDigest.createMany({
      data: [{ id: randomUUID(), userId, digestDate, itemCount: live.length, createdAt: now, updatedAt: now }],
      skipDuplicates: true,
    });
    await tx.$queryRaw`SELECT id FROM notification_digests WHERE user_id = ${userId}::uuid AND digest_date = ${digestDate}::date FOR UPDATE`;
    const digest = await tx.notificationDigest.findUniqueOrThrow({ where: { userId_digestDate: { userId, digestDate } } });
    // Today's was already sent (or given up on): these wait for tomorrow's.
    if (digest.status !== NotificationDigestStatus.pending) return false;

    const claimed = await tx.notification.updateMany({ where: { id: { in: live.map((r) => r.id) }, digestId: null }, data: { digestId: digest.id, updatedAt: now } });
    const itemCount = await tx.notification.count({ where: { digestId: digest.id } });
    await tx.notificationDigest.update({ where: { id: digest.id }, data: { itemCount, updatedAt: now } });
    return claimed.count > 0;
  });
}

async function sendDigest(digestId: string): Promise<"sent" | "retry" | "failed"> {
  const digest = await prisma.notificationDigest.findUnique({ where: { id: digestId }, include: { user: { select: { email: true } } } });
  if (!digest || digest.status !== NotificationDigestStatus.pending) return "sent";
  const items = await prisma.notification.findMany({ where: { digestId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { type: true, payload: true } });
  const rendered = renderAdminDigest(items, ADMIN_DIGEST_MAX_LINES);

  // Built before its admin became one this server may not mail (the build skips them now): its rows are skipped, and the digest,
  // whose statuses have no "skipped", is closed as failed with the same reason so it is never tried again.
  const recipientSkip = notificationSkipFor(digest.user.email);
  if (recipientSkip) {
    const now = new Date();
    const lastError = `Not sent: ${recipientSkip.reason}`;
    await prisma.$transaction(async (tx) => {
      await tx.notificationDigest.update({ where: { id: digestId }, data: { status: NotificationDigestStatus.failed, lastError, updatedAt: now } });
      await tx.notification.updateMany({ where: { digestId }, data: { status: NotificationStatus.skipped, lastError, updatedAt: now } });
    });
    logger.info({ items: items.length }, `[notifications] digest not sent: ${recipientSkip.log}`);
    return "failed";
  }

  try {
    await sendEmail(digest.user.email, rendered.subject, rendered.text, rendered.html);
  } catch (err) {
    const attempts = digest.attempts + 1;
    const lastError = err instanceof Error ? err.message : "Unknown send failure";
    const exhausted = attempts >= NOTIFICATION_MAX_ATTEMPTS;
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.notificationDigest.update({ where: { id: digestId }, data: { attempts, lastError, status: exhausted ? NotificationDigestStatus.failed : NotificationDigestStatus.pending, updatedAt: now } });
      if (exhausted) await tx.notification.updateMany({ where: { digestId }, data: { status: NotificationStatus.failed, attempts, lastError, updatedAt: now } });
    });
    return exhausted ? "failed" : "retry";
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.notificationDigest.update({ where: { id: digestId }, data: { status: NotificationDigestStatus.sent, sentAt: now, attempts: digest.attempts + 1, lastError: null, updatedAt: now } });
    await tx.notification.updateMany({ where: { digestId }, data: { status: NotificationStatus.sent, sentAt: now, attempts: 1, lastError: null, updatedAt: now } });
  });
  return "sent";
}

export interface DigestRunResult {
  built: number;
  sent: number;
  failed: number;
  retrying: number;
}

/** One run: build today's digests from what waited before `now`, then send every pending digest. Throws if any send should be retried. */
export async function runAdminDigests(now: Date = new Date()): Promise<DigestRunResult> {
  const waiting = await prisma.$queryRaw<{ user_id: string }[]>`
    SELECT DISTINCT user_id FROM notifications WHERE status = 'awaiting_digest' AND digest_id IS NULL AND created_at < ${now}`;
  let built = 0;
  for (const { user_id } of waiting) {
    if (await buildDigestFor(user_id, now)) built += 1;
  }

  const pending = await prisma.notificationDigest.findMany({ where: { status: NotificationDigestStatus.pending }, orderBy: { createdAt: "asc" }, select: { id: true } });
  const result: DigestRunResult = { built, sent: 0, failed: 0, retrying: 0 };
  for (const { id } of pending) {
    const outcome = await sendDigest(id);
    if (outcome === "sent") result.sent += 1;
    else if (outcome === "failed") result.failed += 1;
    else result.retrying += 1;
  }
  logger.info({ built: result.built, sent: result.sent, failed: result.failed, retrying: result.retrying }, "[notifications] daily digest run");
  if (result.retrying > 0) throw new Error(`${result.retrying} digest email(s) could not be sent and will be retried`);
  return result;
}
