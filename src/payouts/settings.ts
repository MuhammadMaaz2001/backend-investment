import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { ForbiddenError } from "../errors/AppError";
import { PAYOUT_MINIMUM_DEFAULT, PAYOUT_SETTINGS_ROLES } from "../config/constants";
import { isProduction } from "../config/env";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { resolveActors } from "../lib/actors";

/**
 * The two payout settings (payout_settings, one row, absent until someone first changes either):
 *  - the minimum payout (USD, default 50.00): below it an amount rolls into the investment's next payout, except
 *    its final payout, which is always paid. Changed by admin | super_admin; applies to the next build.
 *  - whether approved payouts may be SENT. The default is on outside production and OFF in production until the
 *    super admin turns it on; only the super admin changes it. While it is off nothing is claimed or sent: approved
 *    lines wait, and the dashboard says so. Money already sent is unaffected.
 * Every change is audited (who, from what, to what) and emailed to every payments admin, naming who made it.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export interface PayoutSettingsView {
  minimumPayout: Prisma.Decimal;
  minimumPayoutIsDefault: boolean;
  sendingEnabled: boolean;
  sendingEnabledIsDefault: boolean;
  updatedAt: Date | null;
  updatedBy: string | null;
}

/** Sending is on by default everywhere except production, where it stays off until the super admin turns it on. */
export const sendingEnabledDefault = (production: boolean) => !production;

export async function getPayoutSettings(db: Db = prisma): Promise<PayoutSettingsView> {
  const row = await db.payoutSettings.findFirst({ where: { id: true } });
  return {
    minimumPayout: row?.minimumPayout ?? new Prisma.Decimal(PAYOUT_MINIMUM_DEFAULT),
    minimumPayoutIsDefault: row?.minimumPayout == null,
    sendingEnabled: row?.sendingEnabled ?? sendingEnabledDefault(isProduction),
    sendingEnabledIsDefault: row?.sendingEnabled == null,
    updatedAt: row?.updatedAt ?? null,
    updatedBy: row?.updatedBy ?? null,
  };
}

/** True while sending payouts is switched off. Read on every send attempt, so a switch takes effect at once. */
export async function isPayoutSendingPaused(): Promise<boolean> {
  return !(await getPayoutSettings()).sendingEnabled;
}

export async function settingsForRead() {
  const s = await getPayoutSettings();
  const actors = await resolveActors(prisma, [s.updatedBy]);
  return {
    minimumPayout: s.minimumPayout.toFixed(2),
    minimumPayoutIsDefault: s.minimumPayoutIsDefault,
    sendingEnabled: s.sendingEnabled,
    sendingEnabledIsDefault: s.sendingEnabledIsDefault,
    updatedAt: s.updatedAt ? s.updatedAt.toISOString() : null,
    updatedBy: s.updatedBy ? (actors.get(s.updatedBy) ?? { id: s.updatedBy, name: null, email: null }) : null,
  };
}

async function announce(tx: Prisma.TransactionClient, type: "payments.payout_minimum_changed" | "payments.payout_sending_changed", actorId: string): Promise<string[]> {
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { email: true } });
  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  return (await notifyMany(tx, { type, userIds: recipients, payload: { changedByEmail: actor?.email ?? null } })).notificationIds;
}

export async function updateMinimumPayout(actor: { id: string; roles: string[] }, minimum: string, meta: { ip?: string | null } = {}) {
  if (!actor.roles.some((r) => PAYOUT_SETTINGS_ROLES.includes(r as never))) throw new ForbiddenError("You are not permitted to change the minimum payout");
  const value = new Prisma.Decimal(minimum);
  const notificationIds = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"payout_settings"}))`;
    const before = await getPayoutSettings(tx);
    const now = new Date();
    await tx.payoutSettings.upsert({
      where: { id: true },
      create: { id: true, minimumPayout: value, updatedBy: actor.id, updatedAt: now },
      update: { minimumPayout: value, updatedBy: actor.id, updatedAt: now },
    });
    await auditLog(tx, {
      actor: actor.id,
      action: "payout_minimum_changed",
      entity: "payout_settings",
      details: { from: before.minimumPayout.toFixed(2), to: value.toFixed(2) },
      ip: meta.ip ?? undefined,
    });
    return announce(tx, "payments.payout_minimum_changed", actor.id);
  });
  await enqueueDispatch(notificationIds);
  return settingsForRead();
}

export async function setPayoutSending(actor: { id: string; roles: string[] }, enabled: boolean, reason: string, meta: { ip?: string | null } = {}) {
  if (!actor.roles.includes("super_admin")) throw new ForbiddenError("Only the super admin can switch payout sending on or off");
  const notificationIds = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"payout_settings"}))`;
    const before = await getPayoutSettings(tx);
    const now = new Date();
    await tx.payoutSettings.upsert({
      where: { id: true },
      create: { id: true, sendingEnabled: enabled, updatedBy: actor.id, updatedAt: now },
      update: { sendingEnabled: enabled, updatedBy: actor.id, updatedAt: now },
    });
    await auditLog(tx, {
      actor: actor.id,
      action: enabled ? "payout_sending_enabled" : "payout_sending_disabled",
      entity: "payout_settings",
      details: { from: before.sendingEnabled, to: enabled, reason },
      ip: meta.ip ?? undefined,
    });
    return announce(tx, "payments.payout_sending_changed", actor.id);
  });
  await enqueueDispatch(notificationIds);
  return settingsForRead();
}
