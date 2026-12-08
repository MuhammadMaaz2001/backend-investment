import { prisma } from "../lib/prisma";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { alertNewRecords } from "../payments/stuckRecords";
import { getPoolingSettings } from "./settings";

/**
 * The periodic pool checks (BullMQ `pool-checks`, jobs/paymentChecks.ts, every 5 minutes). Each is safe to run at any time and as often as you like.
 *
 *  1. Waiting investments: a pooled investment whose money is in but that no pool has had it for `waitingAlertAfterDays` (a setting, 14) gets
 *     payments admins one reminder, and another every `waitingAlertRepeatDays` (7) while it still waits. ONE notice per run however many
 *     investments are waiting; each investment remembers when it was last reminded (pool_wait_alerted_at). It waits from the later of its money
 *     arriving and the last time it was taken out of a pool.
 *  2. A pool waiting for approval with no request to wait for (the approver turned it down): reported once, because nothing else shows it.
 *  3. Notices written while a refund or a bank reversal changed a pool (nobody owns that transaction to send them): emailed from here.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const POOL_NOTICE_TYPES = ["pools.awaiting_activation", "pools.member_left", "payments.pooled_investment_unassigned", "payments.pooled_investments_waiting", "approvals.request_raised"];

export async function alertWaitingPooledInvestments(now: Date): Promise<number> {
  const settings = await getPoolingSettings();
  const waitedSince = new Date(now.getTime() - settings.waitingAlertAfterDays * DAY_MS);
  const remindedBefore = new Date(now.getTime() - settings.waitingAlertRepeatDays * DAY_MS);
  const due = await prisma.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM investments i
    WHERE i.pooling_accepted_at IS NOT NULL AND i.pool_id IS NULL AND i.status = 'funding_received'
      AND GREATEST(
            COALESCE((SELECT max(e.created_at) FROM investment_events e WHERE e.investment_id = i.id AND e.type = 'funds_received'), 'epoch'::timestamp),
            COALESCE((SELECT max(p.created_at) FROM investment_pool_events p WHERE p.investment_id = i.id AND p.type = 'member_removed'), 'epoch'::timestamp)
          ) <= ${waitedSince}
      AND (i.pool_wait_alerted_at IS NULL OR i.pool_wait_alerted_at <= ${remindedBefore})`;
  if (due.length === 0) return 0;
  const notificationIds = await prisma.$transaction(async (tx) => {
    await tx.investment.updateMany({ where: { id: { in: due.map((d) => d.id) } }, data: { poolWaitAlertedAt: now } });
    return (await notifyMany(tx, { type: "payments.pooled_investments_waiting", userIds: await getPaymentsAdminRecipientUserIds(tx) })).notificationIds;
  });
  await enqueueDispatch(notificationIds);
  return due.length;
}

export async function alertPoolsWithoutRequest(now: Date): Promise<number> {
  const stuck = await prisma.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM investment_pools p
    WHERE p.status = 'awaiting_approval'
      AND NOT EXISTS (SELECT 1 FROM approval_requests r WHERE r.entity_type = 'investment_pool' AND r.entity_id = p.id AND r.status = 'pending')`;
  return alertNewRecords(stuck.map((s) => ({ kind: "pool_without_request", recordId: s.id })), { pool_without_request: "pools.stuck_without_request" }, now);
}

/** Emails left `pending` by a transaction that could not dispatch them itself. */
export async function dispatchPendingPoolNotices(): Promise<number> {
  const rows = await prisma.notification.findMany({
    where: { status: "pending", channel: "email", type: { in: POOL_NOTICE_TYPES }, createdAt: { lte: new Date(Date.now() - 60 * 1000) } },
    select: { id: true },
    take: 500,
  });
  await enqueueDispatch(rows.map((r) => r.id));
  return rows.length;
}

export async function runPoolChecks(now: Date = new Date()) {
  const waiting = await alertWaitingPooledInvestments(now);
  const withoutRequest = await alertPoolsWithoutRequest(now);
  const swept = await dispatchPendingPoolNotices();
  return { waiting, withoutRequest, swept };
}
