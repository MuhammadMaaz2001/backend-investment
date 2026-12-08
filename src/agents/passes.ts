import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { SYSTEM_EVENT_ACTOR } from "../investments/events";
import { addDaysUtc, addMonthsUtc, isoDay, todayUtc } from "../commissions/dates";
import { getCommissionSettings, type CommissionSettingsView } from "../commissions/settings";
import { buildCommissionBatch } from "../commissions/batches";
import { sweepClawbacks } from "../commissions/clawback";
import { lapseAgentInTx } from "./service";
import { applyDueReferralLinks } from "./referral";
import { runAgentBankValidationRetry } from "./bank";

/**
 * The agent passes, run once a day (jobs/paymentChecks.ts, 02:15 UTC) and safe to run again at any time:
 *   - LICENCE: an agent whose licence expires within the alert window is told once (the agent in the app, every admin and the super admin by email),
 *     and an agent whose licence has expired is LAPSED (no new investors, no new commission until an admin reinstates them).
 *   - CAPABILITY: when the board has set targets (minimum eligible investors and minimum cleared capital per review period; both settings, empty
 *     until set), an agent whose review period has ended is measured, the result kept (agent_capability_periods, append-only), and an agent who
 *     missed a target is lapsed and the admins told. Nothing is judged while no target is set.
 *   - LINKS: approved links whose effective date has come are put into force.
 *   - COMMISSION: the draft batch is built, and clawbacks that waited on a transfer are applied (commissions/).
 */

export interface AgentPassResult {
  licenceAlerts: number;
  licenceLapses: number;
  capabilityReviews: number;
  capabilityLapses: number;
  linksApplied: number;
  batchPaymentsBuilt: number;
  clawbacksApplied: number;
  remindersRaised: number;
}

// ---------------------------------------------------------------- licence

export async function runLicencePass(today: Date = todayUtc(), settings?: CommissionSettingsView): Promise<{ alerts: number; lapses: number }> {
  const s = settings ?? (await getCommissionSettings());
  const result = { alerts: 0, lapses: 0 };
  const notificationIds: string[] = [];

  const toAlert = await prisma.agentProfile.findMany({
    where: { licenceExpiresOn: { gte: today, lte: addDaysUtc(today, s.licenceAlertDays) }, licenceAlertedAt: null, lapsedAt: null, user: { status: "active" } },
    select: { id: true, userId: true },
    orderBy: { id: "asc" },
  });
  for (const a of toAlert) {
    const done = await prisma.$transaction(async (tx) => {
      const marked = await tx.agentProfile.updateMany({ where: { id: a.id, licenceAlertedAt: null }, data: { licenceAlertedAt: new Date() } });
      if (marked.count === 0) return null;
      await notify(tx, { type: "agent.licence_expiring", userId: a.userId, payload: { agentId: a.id } });
      return (await notifyMany(tx, { type: "agents.licence_expiring", userIds: await getUserIdsWithRoles(["admin", "super_admin"], tx), payload: { agentId: a.id } })).notificationIds;
    });
    if (done) {
      result.alerts += 1;
      notificationIds.push(...done);
    }
  }

  const expired = await prisma.agentProfile.findMany({ where: { licenceExpiresOn: { lt: today }, lapsedAt: null }, select: { id: true }, orderBy: { id: "asc" } });
  for (const a of expired) {
    const done = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${a.id}::uuid FOR UPDATE`;
      return lapseAgentInTx(tx, a.id, { reason: "licence_expired", note: null, actor: SYSTEM_EVENT_ACTOR });
    });
    if (done.lapsed) result.lapses += 1;
    notificationIds.push(...done.notificationIds);
  }
  await enqueueDispatch(notificationIds);
  return result;
}

// ---------------------------------------------------------------- capability

/** What an agent achieved in a review period: the investors they brought in and the capital that cleared, from the assessments made in it (a reinvestment is no new money; an investment that early-exited inside its clawback period is not counted). */
export async function capabilityProgress(db: Prisma.TransactionClient | typeof prisma, agentId: string, start: Date, end: Date): Promise<{ eligibleInvestors: number; clearedCapital: Prisma.Decimal }> {
  const rows = await db.commissionAssessment.findMany({
    where: { agentId, outcome: { not: "reinvestment" }, assessedAt: { gte: start, lt: end } },
    select: { investorId: true, baseAmount: true, rules: true, investment: { select: { originalMaturityDate: true, maturityDate: true } } },
  });
  const investors = new Set<string>();
  let capital = new Prisma.Decimal(0);
  for (const r of rows) {
    const until = (r.rules as { clawbackUntil?: string } | null)?.clawbackUntil;
    const exitedEarly = r.investment.originalMaturityDate !== null && r.investment.maturityDate !== null && until !== undefined && isoDay(r.investment.maturityDate) <= until;
    if (exitedEarly) continue;
    investors.add(r.investorId);
    capital = capital.plus(r.baseAmount);
  }
  return { eligibleInvestors: investors.size, clearedCapital: capital };
}

export async function runCapabilityPass(today: Date = todayUtc(), settings?: CommissionSettingsView): Promise<{ reviews: number; lapses: number }> {
  const s = settings ?? (await getCommissionSettings());
  const { minInvestors, minClearedCapital, reviewMonths } = s.capability;
  const result = { reviews: 0, lapses: 0 };
  if (reviewMonths === null || (minInvestors === null && minClearedCapital === null)) return result;
  const notificationIds: string[] = [];

  const agents = await prisma.agentProfile.findMany({ where: { lapsedAt: null }, select: { id: true, capabilityPeriodStartedOn: true }, orderBy: { id: "asc" } });
  for (const a of agents) {
    if (!a.capabilityPeriodStartedOn) {
      await prisma.agentProfile.updateMany({ where: { id: a.id, capabilityPeriodStartedOn: null }, data: { capabilityPeriodStartedOn: today } });
      continue;
    }
    // More than one period can have ended if the pass did not run for a while: each is judged in turn, a lapse stops the rest.
    for (let guard = 0; guard < 24; guard++) {
      const done = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${a.id}::uuid FOR UPDATE`;
        const agent = await tx.agentProfile.findUniqueOrThrow({ where: { id: a.id }, select: { capabilityPeriodStartedOn: true, lapsedAt: true } });
        if (agent.lapsedAt || !agent.capabilityPeriodStartedOn) return { more: false, lapsed: false, reviewed: false, ids: [] as string[] };
        const start = agent.capabilityPeriodStartedOn;
        const end = addMonthsUtc(start, reviewMonths);
        if (today.getTime() < end.getTime()) return { more: false, lapsed: false, reviewed: false, ids: [] as string[] };

        const progress = await capabilityProgress(tx, a.id, start, end);
        const missed: string[] = [];
        if (minInvestors !== null && progress.eligibleInvestors < minInvestors) missed.push(`${progress.eligibleInvestors} eligible investors against a target of ${minInvestors}`);
        if (minClearedCapital !== null && progress.clearedCapital.lt(minClearedCapital)) missed.push(`USD ${progress.clearedCapital.toFixed(2)} of cleared capital against a target of USD ${minClearedCapital.toFixed(2)}`);
        let lapseEventId: string | null = null;
        let ids: string[] = [];
        if (missed.length > 0) {
          const lapse = await lapseAgentInTx(tx, a.id, { reason: "capability_target_missed", note: `Review period ${isoDay(start)} to ${isoDay(end)}: ${missed.join("; ")}.`, actor: SYSTEM_EVENT_ACTOR });
          lapseEventId = lapse.lapseEventId;
          ids = lapse.notificationIds;
        }
        await tx.agentCapabilityPeriod.create({
          data: {
            agentId: a.id,
            periodStart: start,
            periodEnd: end,
            eligibleInvestors: progress.eligibleInvestors,
            clearedCapital: progress.clearedCapital,
            targetInvestors: minInvestors,
            targetClearedCapital: minClearedCapital,
            met: missed.length === 0,
            lapseEventId,
            evaluatedAt: new Date(),
          },
        });
        await tx.agentProfile.update({ where: { id: a.id }, data: { capabilityPeriodStartedOn: end, updatedAt: new Date() } });
        return { more: missed.length === 0, lapsed: missed.length > 0, reviewed: true, ids };
      });
      if (done.reviewed) result.reviews += 1;
      if (done.lapsed) result.lapses += 1;
      notificationIds.push(...done.ids);
      if (!done.more) break;
    }
  }
  await enqueueDispatch(notificationIds);
  return result;
}

// ---------------------------------------------------------------- reminders

/**
 * Tells each agent, in the app only, about every open note of theirs whose reminder is today (UTC). At most once per note per date: the note is
 * claimed by a guarded update of `reminded_on` in the same transaction as its notice, so a second run on the same day (or two at once) raises
 * nothing more, and a reminder moved to another day is raised again on that day. A deactivated agent is not told.
 */
export async function runAgentReminders(today: Date = todayUtc()): Promise<number> {
  const due = await prisma.agentNote.findMany({
    where: { doneAt: null, remindOn: today, OR: [{ remindedOn: null }, { remindedOn: { not: today } }], agent: { user: { status: "active" } } },
    select: { id: true, agent: { select: { userId: true } } },
    orderBy: { id: "asc" },
  });
  const notificationIds: string[] = [];
  let raised = 0;
  for (const n of due) {
    const ids = await prisma.$transaction(async (tx) => {
      const claimed = await tx.agentNote.updateMany({ where: { id: n.id, doneAt: null, remindOn: today, OR: [{ remindedOn: null }, { remindedOn: { not: today } }] }, data: { remindedOn: today } });
      if (claimed.count === 0) return null;
      return (await notify(tx, { type: "agent.reminder_due", userId: n.agent.userId, payload: { noteId: n.id } })).notificationIds;
    });
    if (ids === null) continue;
    raised += 1;
    notificationIds.push(...ids); // an in-app notice is finished as written; anything else is dispatched below
  }
  await enqueueDispatch(notificationIds);
  return raised;
}

// ---------------------------------------------------------------- the whole day

export async function runAgentDailyPass(today: Date = todayUtc()): Promise<AgentPassResult> {
  const settings = await getCommissionSettings();
  const licence = await runLicencePass(today, settings);
  const capability = await runCapabilityPass(today, settings);
  const linksApplied = await applyDueReferralLinks();
  const clawbacks = await sweepClawbacks();
  const batch = await buildCommissionBatch({ source: "scheduled", today });
  await runAgentBankValidationRetry();
  const remindersRaised = await runAgentReminders(today);
  return {
    licenceAlerts: licence.alerts,
    licenceLapses: licence.lapses,
    capabilityReviews: capability.reviews,
    capabilityLapses: capability.lapses,
    linksApplied,
    batchPaymentsBuilt: batch.paymentsCreated + batch.paymentsUpdated,
    clawbacksApplied: clawbacks.applied,
    remindersRaised,
  };
}
