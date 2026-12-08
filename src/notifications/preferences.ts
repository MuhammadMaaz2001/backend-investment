import { Prisma, AdminEmailDelivery } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, AuditContext } from "../lib/auditLog";
import { ADMIN_DIGEST_CRON_UTC } from "../config/constants";

/**
 * Each person's email settings (October 26 decision). An investor may turn their UPDATE emails off (rules.ts `email: "update"`);
 * security and account emails are always sent. An admin chooses how WORK emails reach them (`email: "work"`): at once, or in one
 * daily digest; alerts are always sent at once. Agents have no setting.
 *
 * One row per person who changed something; no row means the defaults. Every read and write is the session's own user: nothing in
 * a request names whose settings they are. A change is audited (the setting and its old and new value, nothing else).
 */

export const DEFAULT_PREFERENCES = { investorUpdatesEmail: true, adminEmailDelivery: AdminEmailDelivery.immediate } as const;

/** What an investor's settings page lists as always emailed, whatever the switch says. */
export const ALWAYS_EMAILED_TO_INVESTORS = ["Sign-in and security codes", "Changes to your payout bank details", "The closing of your account"] as const;

type Client = Prisma.TransactionClient | typeof prisma;

export async function readPreferences(userId: string, client: Client = prisma) {
  const row = await client.notificationPreference.findUnique({ where: { userId } });
  return { investorUpdatesEmail: row?.investorUpdatesEmail ?? DEFAULT_PREFERENCES.investorUpdatesEmail, adminEmailDelivery: row?.adminEmailDelivery ?? DEFAULT_PREFERENCES.adminEmailDelivery };
}

/** Of these users, the ones who take their work emails in the daily digest. */
export async function digestUserIds(userIds: string[], client: Client = prisma): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await client.notificationPreference.findMany({ where: { userId: { in: userIds }, adminEmailDelivery: AdminEmailDelivery.daily_digest }, select: { userId: true } });
  return new Set(rows.map((r) => r.userId));
}

/** "HH:MM" UTC, read off the digest's schedule (minute and hour fields). */
export function digestTimeUtc(cron: string = ADMIN_DIGEST_CRON_UTC): string {
  const [minute, hour] = cron.trim().split(/\s+/);
  return `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
}

type Setting = "investorUpdatesEmail" | "adminEmailDelivery";

// The one writer: makes the row if needed, changes the one setting, audits a real change (in the same transaction).
async function setPreference<K extends Setting>(actor: AuditContext, setting: K, value: Prisma.NotificationPreferenceUncheckedCreateInput[K], via: "settings" | "email_link") {
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.notificationPreference.createMany({ data: [{ userId: actor.actorId, createdAt: now, updatedAt: now }], skipDuplicates: true });
    await tx.$queryRaw`SELECT user_id FROM notification_preferences WHERE user_id = ${actor.actorId}::uuid FOR UPDATE`;
    const before = await tx.notificationPreference.findUniqueOrThrow({ where: { userId: actor.actorId } });
    if (before[setting] === value) return;
    await tx.notificationPreference.update({ where: { userId: actor.actorId }, data: { [setting]: value, updatedAt: now } });
    await auditLog(tx, {
      actor: actor.actorId,
      action: "notification_preferences_changed",
      entity: "user",
      entityId: actor.actorId,
      details: { setting, from: before[setting], to: value, via },
      ip: actor.ip,
    });
  });
}

export async function getInvestorPreferences(userId: string) {
  const p = await readPreferences(userId);
  return { updatesByEmail: p.investorUpdatesEmail, alwaysEmailed: [...ALWAYS_EMAILED_TO_INVESTORS] };
}

export async function setInvestorPreferences(actor: AuditContext, input: { updatesByEmail: boolean }) {
  await setPreference(actor, "investorUpdatesEmail", input.updatesByEmail, "settings");
  return getInvestorPreferences(actor.actorId);
}

/** The "stop these update emails" link (notifications/unsubscribe.ts): the same switch, audited as coming from the link. */
export async function turnOffUpdatesFromEmailLink(userId: string, ip: string | undefined) {
  await setPreference({ actorId: userId, ip }, "investorUpdatesEmail", false, "email_link");
}

export async function getAdminPreferences(userId: string) {
  const p = await readPreferences(userId);
  return { emailDelivery: p.adminEmailDelivery, digestTimeUtc: digestTimeUtc() };
}

export async function setAdminPreferences(actor: AuditContext, input: { emailDelivery: AdminEmailDelivery }) {
  await setPreference(actor, "adminEmailDelivery", input.emailDelivery, "settings");
  return getAdminPreferences(actor.actorId);
}
