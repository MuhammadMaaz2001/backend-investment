import { Prisma } from "../generated/prisma/client";
import { NotificationChannel, NotificationStatus } from "../generated/prisma/client";
import { NotificationEventType } from "./events";
import { NOTIFICATION_EVENT_CHANNELS, NOTIFICATION_RULES } from "./rules";
import { digestUserIds } from "./preferences";
import { enqueueDispatch as enqueueDispatchJob } from "../jobs/notificationQueue";

/**
 * Notifications module — public API. Every other module that wants to notify a user goes
 * through this, never `sendEmail` directly.
 *
 * ## Transactional rule
 * `notify`/`notifyMany` ONLY write the `notifications` row(s) — pass them the SAME
 * `Prisma.TransactionClient` (`tx`) as the event that caused the notification, so the write
 * commits or rolls back atomically with it. A notification can never exist for something that
 * didn't happen, and can never be silently lost if the transaction rolls back.
 *
 * They do NOT enqueue a dispatch job themselves (a job added from inside a transaction that
 * then rolls back would still be picked up by a worker, sending an email for an event that
 * never happened). The caller must call `enqueueDispatch(notificationIds)` itself, AFTER
 * `prisma.$transaction(...)` has resolved successfully:
 *
 * ```ts
 * const { notificationIds } = await prisma.$transaction(async (tx) => {
 *   ...
 *   return notify(tx, { type: "kyc.approved", userId, payload: { kycId } });
 * });
 * await enqueueDispatch(notificationIds);
 * ```
 *
 * ## Who gets what, and where
 * notifications/rules.ts decides, per event, who the audience is and which channels it uses: `notify`/`notifyMany` write one row
 * per channel the rule lists. An `in_app` row IS the bell entry and is complete the moment it is written (status `sent`, nothing
 * to dispatch), so it is never in the returned `notificationIds`; an `email` row starts `pending` and is dispatched after commit.
 * Callers do not need to know which they got: they pass `notificationIds` to `enqueueDispatch` as before. A work email for an admin
 * who chose the daily digest is written `awaiting_digest` and is not returned either: notifications/digest.ts sends it.
 *
 * ## Idempotency
 * Dispatch runs through a BullMQ job (see jobs/notificationQueue.ts, jobs/notificationWorker.ts)
 * so sending never blocks the caller's request. The job is idempotent: `notifications/dispatch.ts`
 * checks the row's own `status` before ever calling the mailer, so a redelivered/retried job can
 * never send the same email twice. A failed send is retried up to NOTIFICATION_MAX_ATTEMPTS
 * times (config/constants.ts); once exhausted, `status="failed"` + `lastError` is the permanent
 * record — a bounced email is never silently dropped.
 *
 * ## Email content
 * No module ever needs to worry about this: notifications/templates.ts renders a fixed,
 * static subject/body per event type — no case data (documents, dates of birth, addresses,
 * screening/risk info, decision notes) is ever interpolated into an email, by construction.
 */

const NOTIFY_BATCH_SIZE = 500;

export interface NotifyInput {
  type: NotificationEventType;
  userId: string;
  payload?: Record<string, unknown>;
}

export interface NotifyManyInput {
  type: NotificationEventType;
  userIds: string[];
  payload?: Record<string, unknown>;
}

export interface NotifyResult {
  notificationIds: string[];
}

export async function notify(tx: Prisma.TransactionClient, input: NotifyInput): Promise<NotifyResult> {
  return notifyMany(tx, { type: input.type, userIds: [input.userId], payload: input.payload });
}

export async function notifyMany(tx: Prisma.TransactionClient, input: NotifyManyInput): Promise<NotifyResult> {
  const channels = NOTIFICATION_EVENT_CHANNELS[input.type];
  const isWork = NOTIFICATION_RULES[input.type].email === "work";
  const now = new Date();
  const uniqueUserIds = [...new Set(input.userIds)];

  const notificationIds: string[] = [];
  // Written in batches, so an event for thousands of people (a package update, for its holders) is a handful of statements, not thousands.
  for (let start = 0; start < uniqueUserIds.length; start += NOTIFY_BATCH_SIZE) {
    const batch = uniqueUserIds.slice(start, start + NOTIFY_BATCH_SIZE);
    // An admin who takes work emails in the daily digest: their email row waits for it (notifications/digest.ts), never queued now.
    const digest = isWork ? await digestUserIds(batch, tx) : new Set<string>();
    for (const channel of channels) {
      const base = { type: input.type, channel, payload: input.payload as Prisma.InputJsonValue | undefined, createdAt: now, updatedAt: now };
      if (channel === NotificationChannel.in_app) {
        // A bell entry needs no sending: it is finished as written, and nothing needs its id back.
        await tx.notification.createMany({ data: batch.map((userId) => ({ ...base, userId, status: NotificationStatus.sent, sentAt: now })) });
      } else {
        for (const userId of batch) {
          if (digest.has(userId)) {
            await tx.notification.createMany({ data: [{ ...base, userId, status: NotificationStatus.awaiting_digest }] });
            continue;
          }
          const row = await tx.notification.create({ data: { ...base, userId } });
          notificationIds.push(row.id);
        }
      }
    }
  }

  return { notificationIds };
}

// Re-exported so every other module imports notifications/service.ts alone — the BullMQ
// plumbing underneath (jobs/notificationQueue.ts) is an implementation detail callers don't
// need to know about.
//
// Runs AFTER the caller's transaction has committed, so the thing that caused the notification
// has already happened for good. A queue that is unreachable at that moment must therefore never
// turn into a failed request (the caller would report an error for something that succeeded, and
// a retry could repeat it): the failure is logged and the notification row simply stays
// `pending`. The log line carries the count and the queue's own error text, never a recipient.
export async function enqueueDispatch(notificationIds: string[]): Promise<void> {
  try {
    await enqueueDispatchJob(notificationIds);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "unknown error";
    console.error(`[notifications] could not queue ${notificationIds.length} notification(s) for sending; they stay pending: ${reason}`);
  }
}
