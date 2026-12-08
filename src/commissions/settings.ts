import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { AppError, ForbiddenError } from "../errors/AppError";
import {
  COMMISSION_CLAWBACK_MONTHS_DEFAULT,
  COMMISSION_FLOOR_DEFAULT_USD,
  COMMISSION_LICENCE_ALERT_DAYS_DEFAULT,
  COMMISSION_MINIMUM_PAYMENT_DEFAULT,
  COMMISSION_PAYABLE_AFTER_DAYS_DEFAULT,
  COMMISSION_SETTINGS_ROLES,
} from "../config/constants";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { resolveActors } from "../lib/actors";
import { todayUtc } from "./dates";
import type { UpdateCommissionSettingsInput } from "./schema";

/**
 * The commission settings (commission_settings, one row, absent until someone first changes one; a NULL column means "the default" and,
 * for the capability targets, "not set"). Changed by admin | super_admin; every change is audited (who, what, from, to) and emailed to
 * every payments admin naming who made it, so a setting never moves quietly. A change applies to what happens NEXT: a commission already
 * recorded keeps the clawback date and payable date it was recorded with.
 *   floor                the investor's running total under the agent must reach this for a commission (default 250,000)
 *   payable after days   how long after activation a commission may be paid (default 0)
 *   clawback months      an early exit within this many months of activation takes the commission back (default 12)
 *   minimum payment      a batch pays an agent only when what is due reaches this (default 0)
 *   hold while lapsed    payment of earned commission waits while the agent is lapsed (default on)
 *   tax withholding      0 until the tax advisors confirm (a CHECK allows nothing else)
 *   capability targets   minimum investors and minimum cleared capital per review period; empty until the board sets them
 *   licence alert days   admins and the agent are told this many days before a licence expires (default 30)
 */

type Db = Prisma.TransactionClient | typeof prisma;
const D = (v: string | number) => new Prisma.Decimal(v);

export interface CommissionSettingsView {
  floorAmount: Prisma.Decimal;
  payableAfterDays: number;
  clawbackPeriodMonths: number;
  minimumPayment: Prisma.Decimal;
  holdPaymentWhileLapsed: boolean;
  taxWithholdingPct: Prisma.Decimal;
  capability: { minInvestors: number | null; minClearedCapital: Prisma.Decimal | null; reviewMonths: number | null };
  licenceAlertDays: number;
  /** Which values are the built-in default rather than set by a person. */
  isDefault: Record<"floorAmount" | "payableAfterDays" | "clawbackPeriodMonths" | "minimumPayment" | "holdPaymentWhileLapsed" | "licenceAlertDays", boolean>;
  updatedAt: Date | null;
  updatedBy: string | null;
}

export async function getCommissionSettings(db: Db = prisma): Promise<CommissionSettingsView> {
  const row = await db.commissionSettings.findFirst({ where: { id: true } });
  return {
    floorAmount: row?.floorAmount ?? D(COMMISSION_FLOOR_DEFAULT_USD),
    payableAfterDays: row?.payableAfterDays ?? COMMISSION_PAYABLE_AFTER_DAYS_DEFAULT,
    clawbackPeriodMonths: row?.clawbackPeriodMonths ?? COMMISSION_CLAWBACK_MONTHS_DEFAULT,
    minimumPayment: row?.minimumPayment ?? D(COMMISSION_MINIMUM_PAYMENT_DEFAULT),
    holdPaymentWhileLapsed: row?.holdPaymentWhileLapsed ?? true,
    taxWithholdingPct: row?.taxWithholdingPct ?? D(0),
    capability: { minInvestors: row?.capabilityMinInvestors ?? null, minClearedCapital: row?.capabilityMinClearedCapital ?? null, reviewMonths: row?.capabilityReviewMonths ?? null },
    licenceAlertDays: row?.licenceAlertDays ?? COMMISSION_LICENCE_ALERT_DAYS_DEFAULT,
    isDefault: {
      floorAmount: row?.floorAmount == null,
      payableAfterDays: row?.payableAfterDays == null,
      clawbackPeriodMonths: row?.clawbackPeriodMonths == null,
      minimumPayment: row?.minimumPayment == null,
      holdPaymentWhileLapsed: row?.holdPaymentWhileLapsed == null,
      licenceAlertDays: row?.licenceAlertDays == null,
    },
    updatedAt: row?.updatedAt ?? null,
    updatedBy: row?.updatedBy ?? null,
  };
}

export async function settingsForRead() {
  const s = await getCommissionSettings();
  const actors = await resolveActors(prisma, [s.updatedBy]);
  return {
    floorAmount: s.floorAmount.toFixed(2),
    payableAfterDays: s.payableAfterDays,
    clawbackPeriodMonths: s.clawbackPeriodMonths,
    minimumPayment: s.minimumPayment.toFixed(2),
    holdPaymentWhileLapsed: s.holdPaymentWhileLapsed,
    taxWithholdingPct: s.taxWithholdingPct.toFixed(2),
    capability: {
      minInvestors: s.capability.minInvestors,
      minClearedCapital: s.capability.minClearedCapital ? s.capability.minClearedCapital.toFixed(2) : null,
      reviewMonths: s.capability.reviewMonths,
    },
    licenceAlertDays: s.licenceAlertDays,
    isDefault: s.isDefault,
    updatedAt: s.updatedAt ? s.updatedAt.toISOString() : null,
    updatedBy: s.updatedBy ? (actors.get(s.updatedBy) ?? { id: s.updatedBy, name: null, email: null }) : null,
  };
}

/** The values as a plain object of text, for the audit entry (a decimal as its text). */
function plain(s: CommissionSettingsView) {
  return {
    floorAmount: s.floorAmount.toFixed(2),
    payableAfterDays: s.payableAfterDays,
    clawbackPeriodMonths: s.clawbackPeriodMonths,
    minimumPayment: s.minimumPayment.toFixed(2),
    holdPaymentWhileLapsed: s.holdPaymentWhileLapsed,
    taxWithholdingPct: s.taxWithholdingPct.toFixed(2),
    capabilityMinInvestors: s.capability.minInvestors,
    capabilityMinClearedCapital: s.capability.minClearedCapital ? s.capability.minClearedCapital.toFixed(2) : null,
    capabilityReviewMonths: s.capability.reviewMonths,
    licenceAlertDays: s.licenceAlertDays,
  };
}

export async function updateCommissionSettings(actor: { id: string; roles: string[] }, input: UpdateCommissionSettingsInput, meta: { ip?: string | null } = {}) {
  if (!actor.roles.some((r) => COMMISSION_SETTINGS_ROLES.includes(r as never))) throw new ForbiddenError("You are not permitted to change the commission settings");

  const notificationIds = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"commission_settings"}))`;
    const row = await tx.commissionSettings.findFirst({ where: { id: true } });
    const before = await getCommissionSettings(tx);

    // Only a key that was sent changes; `null` puts it back to the default (or, for a target, to "not set").
    const next = {
      floorAmount: "floorAmount" in input ? (input.floorAmount === null ? null : D(input.floorAmount!)) : (row?.floorAmount ?? null),
      payableAfterDays: "payableAfterDays" in input ? input.payableAfterDays! : (row?.payableAfterDays ?? null),
      clawbackPeriodMonths: "clawbackPeriodMonths" in input ? input.clawbackPeriodMonths! : (row?.clawbackPeriodMonths ?? null),
      minimumPayment: "minimumPayment" in input ? (input.minimumPayment === null ? null : D(input.minimumPayment!)) : (row?.minimumPayment ?? null),
      holdPaymentWhileLapsed: "holdPaymentWhileLapsed" in input ? input.holdPaymentWhileLapsed! : (row?.holdPaymentWhileLapsed ?? null),
      taxWithholdingPct: "taxWithholdingPct" in input ? (input.taxWithholdingPct === null ? null : D(input.taxWithholdingPct!)) : (row?.taxWithholdingPct ?? null),
      capabilityMinInvestors: "capabilityMinInvestors" in input ? input.capabilityMinInvestors! : (row?.capabilityMinInvestors ?? null),
      capabilityMinClearedCapital: "capabilityMinClearedCapital" in input ? (input.capabilityMinClearedCapital === null ? null : D(input.capabilityMinClearedCapital!)) : (row?.capabilityMinClearedCapital ?? null),
      capabilityReviewMonths: "capabilityReviewMonths" in input ? input.capabilityReviewMonths! : (row?.capabilityReviewMonths ?? null),
      licenceAlertDays: "licenceAlertDays" in input ? input.licenceAlertDays! : (row?.licenceAlertDays ?? null),
    };
    if ((next.capabilityMinInvestors !== null || next.capabilityMinClearedCapital !== null) && next.capabilityReviewMonths === null) {
      throw new AppError(422, "CAPABILITY_NEEDS_REVIEW_PERIOD", "Capability targets need a review period: say how many months each review covers.");
    }

    const now = new Date();
    await tx.commissionSettings.upsert({ where: { id: true }, create: { id: true, ...next, updatedBy: actor.id, updatedAt: now }, update: { ...next, updatedBy: actor.id, updatedAt: now } });
    const after = await getCommissionSettings(tx);

    // The first review period starts the day the board sets a target (never at some earlier date, which would judge agents against a
    // period in which no target existed); a change to the review length applies from the period in progress.
    const hadTargets = before.capability.minInvestors !== null || before.capability.minClearedCapital !== null;
    const hasTargets = after.capability.minInvestors !== null || after.capability.minClearedCapital !== null;
    if (!hadTargets && hasTargets) await tx.agentProfile.updateMany({ where: { lapsedAt: null }, data: { capabilityPeriodStartedOn: todayUtc() } });

    const b = plain(before);
    const a = plain(after);
    const changed = (Object.keys(a) as (keyof typeof a)[]).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    if (changed.length === 0) return [];
    await auditLog(tx, {
      actor: actor.id,
      action: "commission_settings_changed",
      entity: "commission_settings",
      details: { changed, from: Object.fromEntries(changed.map((k) => [k, b[k]])), to: Object.fromEntries(changed.map((k) => [k, a[k]])) },
      ip: meta.ip ?? undefined,
    });
    const me = await tx.user.findUnique({ where: { id: actor.id }, select: { email: true } });
    return (await notifyMany(tx, { type: "commissions.settings_changed", userIds: await getPaymentsAdminRecipientUserIds(tx), payload: { changedByEmail: me?.email ?? null } })).notificationIds;
  });
  await enqueueDispatch(notificationIds);
  return settingsForRead();
}
