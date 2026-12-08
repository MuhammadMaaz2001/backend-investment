import { Prisma } from "../generated/prisma/client";
import type { CommissionTier } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { AppError, ForbiddenError } from "../errors/AppError";
import { COMMISSION_TIER_ROLES } from "../config/constants";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import type { ReplaceTiersInput } from "./schema";

/**
 * The commission tiers (commission_tiers). A tier starts at an amount of the investor's RUNNING TOTAL under the agent; the tier a total
 * reaches is the one with the highest start at or below it ("highest tier reached", MoneyFlow §7a). `maxAmount` is shown to people and
 * is not used to pick a tier. Edited by the super admin alone, as a whole set: a tier that is unchanged stays as it is, one that
 * changes is retired (active = false, kept for the commissions that were recorded with it) and replaced. Every commission snapshots its
 * tier's bounds and rate when it is recorded, so a later edit never moves an earlier commission.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export interface TierView {
  id: string;
  minAmount: string;
  maxAmount: string | null;
  rate: string;
}

export const tierView = (t: Pick<CommissionTier, "id" | "minAmount" | "maxAmount" | "rate">): TierView => ({
  id: t.id,
  minAmount: t.minAmount.toFixed(2),
  maxAmount: t.maxAmount ? t.maxAmount.toFixed(2) : null,
  rate: t.rate.toFixed(2),
});

export async function listActiveTiers(db: Db = prisma): Promise<CommissionTier[]> {
  return db.commissionTier.findMany({ where: { active: true }, orderBy: { minAmount: "asc" } });
}

/** The tier a running total reaches: the active tier with the highest start at or below it; null when it is below every tier. */
export async function tierFor(db: Db, runningTotal: Prisma.Decimal): Promise<CommissionTier | null> {
  return db.commissionTier.findFirst({ where: { active: true, minAmount: { lte: runningTotal } }, orderBy: { minAmount: "desc" } });
}

export async function tiersForRead() {
  const tiers = await listActiveTiers();
  const updatedBy = tiers.map((t) => t.updatedBy).find(Boolean) ?? null;
  const latest = tiers.reduce<Date | null>((acc, t) => (acc && acc > t.updatedAt ? acc : t.updatedAt), null);
  return { tiers: tiers.map(tierView), updatedAt: latest ? latest.toISOString() : null, updatedBy };
}

export async function replaceTiers(actor: { id: string; roles: string[] }, input: ReplaceTiersInput, meta: { ip?: string | null } = {}) {
  if (!actor.roles.some((r) => COMMISSION_TIER_ROLES.includes(r as never))) throw new ForbiddenError("Only the super admin can change the commission tiers");
  const wanted = input.tiers.map((t) => ({ minAmount: new Prisma.Decimal(t.minAmount), maxAmount: t.maxAmount ? new Prisma.Decimal(t.maxAmount) : null, rate: new Prisma.Decimal(t.rate) }));
  const starts = new Set(wanted.map((t) => t.minAmount.toFixed(2)));
  if (starts.size !== wanted.length) throw new AppError(422, "TIER_STARTS_NOT_UNIQUE", "Two tiers start at the same amount.");
  for (const t of wanted) {
    if (t.maxAmount && t.maxAmount.lte(t.minAmount)) throw new AppError(422, "TIER_RANGE_INVALID", "A tier's upper amount must be above the amount it starts at.");
  }

  const notificationIds = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"commission_tiers"}))`;
    const current = await listActiveTiers(tx);
    const same = (c: CommissionTier, w: (typeof wanted)[number]) => c.minAmount.equals(w.minAmount) && c.rate.equals(w.rate) && (c.maxAmount?.toFixed(2) ?? null) === (w.maxAmount?.toFixed(2) ?? null);
    const keep = new Set<string>();
    const toCreate: typeof wanted = [];
    for (const w of wanted) {
      const match = current.find((c) => same(c, w));
      if (match) keep.add(match.id);
      else toCreate.push(w);
    }
    const toRetire = current.filter((c) => !keep.has(c.id));
    if (toRetire.length === 0 && toCreate.length === 0) return [];

    const now = new Date();
    // Retired first, so a new tier at the same start does not meet the one-active-tier-per-start index.
    if (toRetire.length > 0) await tx.commissionTier.updateMany({ where: { id: { in: toRetire.map((t) => t.id) } }, data: { active: false, updatedBy: actor.id, updatedAt: now } });
    for (const w of toCreate) await tx.commissionTier.create({ data: { minAmount: w.minAmount, maxAmount: w.maxAmount, rate: w.rate, active: true, updatedBy: actor.id, updatedAt: now } });

    await auditLog(tx, {
      actor: actor.id,
      action: "commission_tiers_changed",
      entity: "commission_tiers",
      details: { from: current.map(tierView), to: wanted.map((w) => ({ minAmount: w.minAmount.toFixed(2), maxAmount: w.maxAmount?.toFixed(2) ?? null, rate: w.rate.toFixed(2) })) },
      ip: meta.ip ?? undefined,
    });
    const me = await tx.user.findUnique({ where: { id: actor.id }, select: { email: true } });
    return (await notifyMany(tx, { type: "commissions.tiers_changed", userIds: await getPaymentsAdminRecipientUserIds(tx), payload: { changedByEmail: me?.email ?? null } })).notificationIds;
  });
  await enqueueDispatch(notificationIds);
  return tiersForRead();
}
