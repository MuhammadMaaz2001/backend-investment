import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { MATURITY_ADMIN_ROLES, MATURITY_ALERT_DAYS, SYSTEM_ACTOR_ID } from "../config/constants";
import { SYSTEM_EVENT_ACTOR, transitionInvestment } from "../investments/events";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { finishEarlyExitSettlements } from "./earlyExit";
import { utcDay } from "./dates";

/**
 * The daily maturity pass (jobs/maturity.ts runs it at 01:30 UTC, before the 03:00 payout build). Two idempotent steps, each one
 * transaction per investment under its row lock, so running it twice, or two instances at once, does each thing once:
 *
 *   1. The 30-day task: an ACTIVE investment within MATURITY_ALERT_DAYS of its maturity date tells every admin and super admin once
 *      (in-app and email, `maturity.approaching`). `maturity_alert_sent_at` is set in the same transaction as the notice. The admin then
 *      sends the investor their notice themselves (maturity/adminService.ts); nothing is sent to the investor from here.
 *   2. Maturing: an ACTIVE investment on or past its maturity date becomes `matured` (event `matured`, by the system). Accrual stops by
 *      itself (the last earning day is the day before maturity) and the next payout build raises the final payout whatever its size.
 *      Nothing else happens at maturity: settling the principal, the buffer and any advance is an admin's decision (maturity/settlement).
 *
 * The alert runs first, so an investment a stopped server left past its date still gets its task before it is marked matured.
 */

const DAY_MS = 24 * 60 * 60 * 1000;


const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export interface MaturityPassResult {
  alerted: number;
  matured: number;
  /** Approved early exits whose settlement was completed this pass. */
  settled: number;
}

async function raiseApproachingAlerts(today: Date, only?: readonly string[]): Promise<number> {
  const horizon = new Date(today.getTime() + MATURITY_ALERT_DAYS * DAY_MS);
  const due = await prisma.investment.findMany({
    where: { status: "active", maturityDate: { not: null, lte: horizon }, maturityAlertSentAt: null, ...(only ? { id: { in: [...only] } } : {}) },
    orderBy: { maturityDate: "asc" },
    select: { id: true },
  });
  let alerted = 0;
  for (const { id } of due) {
    const notificationIds = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${id}::uuid FOR UPDATE`;
      const marked = await tx.investment.updateMany({ where: { id, status: "active", maturityAlertSentAt: null }, data: { maturityAlertSentAt: new Date() } });
      if (marked.count === 0) return null;
      await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "maturity_alert_raised", entity: "investment", entityId: id, details: { daysAhead: MATURITY_ALERT_DAYS } });
      const recipients = await getUserIdsWithRoles(MATURITY_ADMIN_ROLES, tx);
      return (await notifyMany(tx, { type: "maturity.approaching", userIds: recipients, payload: { investmentId: id } })).notificationIds;
    });
    if (notificationIds === null) continue;
    alerted += 1;
    await enqueueDispatch(notificationIds);
  }
  return alerted;
}

async function markMatured(today: Date, only?: readonly string[]): Promise<number> {
  const due = await prisma.investment.findMany({
    where: { status: "active", maturityDate: { not: null, lte: today }, ...(only ? { id: { in: [...only] } } : {}) },
    orderBy: { maturityDate: "asc" },
    select: { id: true, maturityDate: true },
  });
  let matured = 0;
  for (const { id, maturityDate } of due) {
    const changed = await prisma.$transaction(async (tx) => {
      const result = await transitionInvestment(tx, {
        investmentId: id,
        from: ["active"],
        to: "matured",
        type: "matured",
        actor: SYSTEM_EVENT_ACTOR,
        metadata: { maturityDate: isoDay(maturityDate!) },
      });
      if (!result.changed) return false;
      await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "investment_matured", entity: "investment", entityId: id, details: { maturityDate: isoDay(maturityDate!) } });
      return true;
    });
    if (changed) matured += 1;
  }
  return matured;
}

/** `only` limits the pass to those investments (used by the dev scenario seed, which must not touch anyone else's); the daily job leaves it out. */
export async function runMaturityPass(now: Date = new Date(), only?: readonly string[]): Promise<MaturityPassResult> {
  const today = utcDay(now);
  const alerted = await raiseApproachingAlerts(today, only);
  const matured = await markMatured(today, only);
  // An approved early exit waits only for its last profit period; once that is in, its settlement runs.
  const settled = await finishEarlyExitSettlements();
  return { alerted, matured, settled };
}
