import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { PROFIT_PERIODS_DUE_REMINDER_DAYS } from "../config/constants";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { assessNextPeriod } from "./nextPeriod";
import { SCOPE_STATUSES } from "./preview";

// Profit periods due: the packages whose next period could be entered now (a quarter has ended and nothing covers it yet).
// "Due" is exactly GET /admin/profit-periods/next marking the suggestion ready (assessNextPeriod), so the reminder, the
// list and the dashboard count can never disagree with the suggestion an admin opens. Published and archived packages
// (an archived one still has live investments); the investments the periods reach (active and matured).
//
// The daily check tells the payments admins once on the day a package is first due for a window, and reminds them once
// PROFIT_PERIODS_DUE_REMINDER_DAYS later if it still is: never more for that window. What was told is remembered in
// stuck_record_alerts (as reverse reconciliation does), keyed on the package and the window's last day, so a new quarter
// starts afresh and a draft deleted and entered again does not start the count over. Reads only, apart from that.

const DAY_MS = 86_400_000;

export interface PeriodDue {
  packageId: string;
  packageName: string;
  firstDay: string;
  lastDay: string;
  label: string;
}

/** Every package with a profit period due, by name. Read-only (the dashboard counts it). */
export async function listPeriodsDue(): Promise<PeriodDue[]> {
  const packages = await prisma.package.findMany({
    where: {
      status: { in: ["published", "archived"] },
      investments: { some: { status: { in: [...SCOPE_STATUSES] }, startDate: { not: null }, maturityDate: { not: null } } },
    },
    select: { id: true, name: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  const due: PeriodDue[] = [];
  for (const pkg of packages) {
    const next = await assessNextPeriod(pkg.id);
    if (next.ready) due.push({ packageId: pkg.id, packageName: pkg.name, firstDay: next.firstDay, lastDay: next.lastDay, label: next.label });
  }
  return due;
}

/** GET /admin/profit-periods/due: the list, and its size (the dashboard's count). */
export async function getPeriodsDue(): Promise<{ packages: PeriodDue[]; total: number }> {
  const packages = await listPeriodsDue();
  return { packages, total: packages.length };
}

export async function countPeriodsDue(): Promise<number> {
  return (await listPeriodsDue()).length;
}

const firstKind = (lastDay: string) => `profit_period_due:${lastDay}`;
const reminderKind = (lastDay: string) => `profit_period_due_reminder:${lastDay}`;

const payloadOf = (packages: PeriodDue[]) => ({
  windowEnd: packages[0].lastDay,
  packageIds: packages.map((p) => p.packageId),
  packageNames: packages.map((p) => p.packageName),
});

/** The daily check (jobs/paymentChecks.ts). Safe to run at any time and as often as you like: each package is told at most
 * twice per window. One notice per run for the packages newly due, one for those reminded. */
export async function runProfitPeriodsDueCheck(now: Date = new Date()): Promise<{ due: number; notified: number; reminded: number }> {
  const due = await listPeriodsDue();
  if (due.length === 0) return { due: 0, notified: 0, reminded: 0 };
  const remindFrom = new Date(now.getTime() - PROFIT_PERIODS_DUE_REMINDER_DAYS * DAY_MS);
  const key = (kind: string, recordId: string) => `${kind}|${recordId}`;

  const result = await prisma.$transaction(async (tx) => {
    const firsts = await tx.stuckRecordAlert.createManyAndReturn({
      data: due.map((d) => ({ id: randomUUID(), kind: firstKind(d.lastDay), recordId: d.packageId, firstAlertedAt: now })),
      skipDuplicates: true,
    });
    const told = new Set(firsts.map((f) => key(f.kind, f.recordId)));
    const newlyDue = due.filter((d) => told.has(key(firstKind(d.lastDay), d.packageId)));

    const toldLongAgo = await tx.stuckRecordAlert.findMany({
      where: { OR: due.map((d) => ({ kind: firstKind(d.lastDay), recordId: d.packageId })), firstAlertedAt: { lte: remindFrom } },
      select: { kind: true, recordId: true },
    });
    const longAgo = new Set(toldLongAgo.map((a) => key(a.kind, a.recordId)));
    const stillDue = due.filter((d) => longAgo.has(key(firstKind(d.lastDay), d.packageId)));
    const reminders = stillDue.length
      ? await tx.stuckRecordAlert.createManyAndReturn({
          data: stillDue.map((d) => ({ id: randomUUID(), kind: reminderKind(d.lastDay), recordId: d.packageId, firstAlertedAt: now })),
          skipDuplicates: true,
        })
      : [];
    const reminded = new Set(reminders.map((r) => key(r.kind, r.recordId)));
    const remindedNow = stillDue.filter((d) => reminded.has(key(reminderKind(d.lastDay), d.packageId)));

    const notificationIds: string[] = [];
    if (newlyDue.length > 0 || remindedNow.length > 0) {
      const recipients = await getPaymentsAdminRecipientUserIds(tx);
      if (newlyDue.length > 0) notificationIds.push(...(await notifyMany(tx, { type: "returns.profit_periods_due", userIds: recipients, payload: payloadOf(newlyDue) })).notificationIds);
      if (remindedNow.length > 0) notificationIds.push(...(await notifyMany(tx, { type: "returns.profit_periods_due_reminder", userIds: recipients, payload: payloadOf(remindedNow) })).notificationIds);
    }
    return { notificationIds, notified: newlyDue.length, reminded: remindedNow.length };
  });

  await enqueueDispatch(result.notificationIds);
  return { due: due.length, notified: result.notified, reminded: result.reminded };
}
