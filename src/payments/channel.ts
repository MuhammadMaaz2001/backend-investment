import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { AppError, ForbiddenError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { logger } from "../lib/logger";
import { sendEmail } from "../lib/mailer";
import { resolveActors } from "../lib/actors";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { getPayoutSettings } from "../payouts/settings";
import { BRAND } from "../config/brand";

/**
 * How money moves: through Airwallex (webhooks in, transfers out by the sweeper) or by hand (staff receive or pay it outside the system and
 * record it; a different admin confirms). Two things decide a payment's channel:
 *
 *   - the DEFAULT OUTBOUND RAIL (payout_settings.default_outbound_rail; the super admin alone changes it, with a reason and an authenticator
 *     code). It is copied onto each outbound payment when the payment is created (createOutboundPaymentInTx), so changing it never rewrites a
 *     payment that already exists;
 *   - a per-payment exception, "pay manually instead" (payments/channelSwitch.ts), allowed only while nothing has gone to Airwallex.
 *
 * A deployment with no Airwallex at all (no webhook secret) can only be manual: the effective rail is manual whatever is stored, and nothing
 * here or anywhere reaches Airwallex (config/startupChecks.ts's airwallexConnected). The payout kill switch (payouts/settings.ts) only stops
 * the Airwallex sender; recording a manual payment, or moving one to manual, is never blocked by it.
 */

export const RAILS = ["airwallex", "manual"] as const;
export type Rail = (typeof RAILS)[number];

type Db = Prisma.TransactionClient | typeof prisma;

export interface RailSettingsView {
  airwallexConnected: boolean;
  /** What the super admin chose (or 'airwallex' when nobody ever did). */
  configured: Rail;
  isDefault: boolean;
  /** What is actually used for a new payment: always 'manual' when Airwallex is not connected. */
  effective: Rail;
  lockedReason: string | null;
  updatedAt: Date | null;
  updatedBy: string | null;
}

export const NOT_CONNECTED_TEXT = `${BRAND.name} is not connected to Airwallex on this server, so every payment is made and recorded by hand.`;

export async function getRailSettings(db: Db = prisma): Promise<RailSettingsView> {
  const row = await db.payoutSettings.findFirst({ where: { id: true } });
  const configured: Rail = row?.defaultOutboundRail === "manual" ? "manual" : "airwallex";
  const connected = env.AIRWALLEX_CONNECTED;
  return {
    airwallexConnected: connected,
    configured,
    isDefault: row?.defaultOutboundRail == null,
    effective: connected ? configured : "manual",
    lockedReason: connected ? null : NOT_CONNECTED_TEXT,
    updatedAt: row?.updatedAt ?? null,
    updatedBy: row?.updatedBy ?? null,
  };
}

/** The rail a payment created right now gets. */
export async function effectiveOutboundRail(db: Db = prisma): Promise<Rail> {
  if (!env.AIRWALLEX_CONNECTED) return "manual";
  return (await getRailSettings(db)).effective;
}

/**
 * Whether an investor's or agent's payout account must have been accepted by Airwallex before money may go to it. Only the Airwallex rail needs
 * that: a payment that is paid by hand needs a complete account and nothing more (and in a deployment with no Airwallex the check never runs).
 * `rail` is the payment's own rail when known; otherwise the default decides.
 */
export async function accountValidationRequired(db: Db, rail?: Rail): Promise<boolean> {
  if (!env.AIRWALLEX_CONNECTED) return false;
  return (rail ?? (await effectiveOutboundRail(db))) === "airwallex";
}

export async function railSettingsForRead() {
  const s = await getRailSettings();
  const actors = await resolveActors(prisma, [s.updatedBy]);
  return {
    airwallexConnected: s.airwallexConnected,
    webhooksEnabled: s.airwallexConnected,
    outboundRail: { configured: s.configured, effective: s.effective, isDefault: s.isDefault, lockedReason: s.lockedReason },
    sendingEnabled: (await getPayoutSettings()).sendingEnabled,
    updatedAt: s.updatedAt ? s.updatedAt.toISOString() : null,
    updatedBy: s.updatedBy ? (actors.get(s.updatedBy) ?? { id: s.updatedBy, name: null, email: null }) : null,
  };
}

async function sendRailAlert(actorId: string, from: Rail, to: Rail, reason: string, ip: string | undefined): Promise<void> {
  if (env.SECURITY_ALERT_EMAILS.length === 0) return;
  try {
    const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { email: true } });
    const body = [
      "The super admin changed how outgoing payments are made.",
      "",
      `From: ${from === "manual" ? "paid by hand" : "sent through Airwallex"}`,
      `To: ${to === "manual" ? "paid by hand" : "sent through Airwallex"}`,
      `Reason given: ${reason}`,
      `Time: ${new Date().toISOString()}`,
      `From address: ${ip ?? "unknown"}`,
      `Account: ${actor?.email ?? "unknown"}`,
      "",
      "If this was not expected, sign in to the admin screen and review it now.",
    ].join("\n");
    await Promise.allSettled(
      env.SECURITY_ALERT_EMAILS.map((addr) =>
        sendEmail(addr, "Security alert: how outgoing payments are made was changed", body).catch((err: unknown) => {
          logger.error({ err }, "[payments] rail change alert email failed to send");
        }),
      ),
    );
  } catch (err) {
    logger.error({ err }, "[payments] rail change alert could not be prepared");
  }
}

/** Super admin only. The caller has already required the authenticator code (the route does). */
export async function setDefaultOutboundRail(actor: { id: string; roles: string[] }, rail: Rail, reason: string, meta: { ip?: string | null } = {}) {
  if (!actor.roles.includes("super_admin")) throw new ForbiddenError("Only the super admin can change how outgoing payments are made");
  if (rail === "airwallex" && !env.AIRWALLEX_CONNECTED) throw new AppError(409, "AIRWALLEX_NOT_CONNECTED", NOT_CONNECTED_TEXT);

  const { before, notificationIds } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"payout_settings"}))`;
    const before = await getRailSettings(tx);
    const now = new Date();
    await tx.payoutSettings.upsert({
      where: { id: true },
      create: { id: true, defaultOutboundRail: rail, updatedBy: actor.id, updatedAt: now },
      update: { defaultOutboundRail: rail, updatedBy: actor.id, updatedAt: now },
    });
    await auditLog(tx, {
      actor: actor.id,
      action: "outbound_rail_changed",
      entity: "payout_settings",
      details: { from: before.configured, to: rail, reason },
      ip: meta.ip ?? undefined,
    });
    const recipients = await getPaymentsAdminRecipientUserIds(tx);
    const who = await tx.user.findUnique({ where: { id: actor.id }, select: { email: true } });
    const { notificationIds } = await notifyMany(tx, { type: "payments.outbound_rail_changed", userIds: recipients, payload: { changedByEmail: who?.email ?? null } });
    return { before, notificationIds };
  });
  await enqueueDispatch(notificationIds);
  await sendRailAlert(actor.id, before.configured, rail, reason, meta.ip ?? undefined);
  return railSettingsForRead();
}
