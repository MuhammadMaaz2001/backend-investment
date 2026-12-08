import { Prisma } from "../generated/prisma/client";
import { auditLog } from "../lib/auditLog";
import { notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import type { ChangeActor } from "./bankDetails";

// A package's return terms (returns engine): the investor's default share of a profit, its ROI range, and
// for a package whose tenure the investor chooses its range per tenure. Admins change them with NO approval
// (there is one super admin; same decision as the receiving bank details), so what keeps a change from being
// quiet is visibility: a changing save writes an audit entry and emails every PAYMENTS_ADMIN_ROLES holder
// which package changed and by whom. Terms apply to NEW investments only; an investment freezes its range at
// signing. Saving exactly what is stored is a silent no-op.

export interface TermsSnapshot {
  defaultInvestorSharePct: string;
  roiMin: string | null;
  roiMax: string | null;
  tiers: { tenureYears: number; roiMin: string; roiMax: string }[];
}

const money2 = (v: Prisma.Decimal | string | null) => (v === null ? null : new Prisma.Decimal(v.toString()).toFixed(2));

export function termsSnapshot(
  pkg: { defaultInvestorSharePct: Prisma.Decimal | string; roiMin: Prisma.Decimal | string | null; roiMax: Prisma.Decimal | string | null },
  tiers: { tenureYears: number; roiMin: Prisma.Decimal | string; roiMax: Prisma.Decimal | string }[],
): TermsSnapshot {
  return {
    defaultInvestorSharePct: money2(pkg.defaultInvestorSharePct)!,
    roiMin: money2(pkg.roiMin),
    roiMax: money2(pkg.roiMax),
    tiers: [...tiers]
      .sort((a, b) => a.tenureYears - b.tenureYears)
      .map((t) => ({ tenureYears: t.tenureYears, roiMin: money2(t.roiMin)!, roiMax: money2(t.roiMax)! })),
  };
}

/** The tiers as an admin reads them. */
export function tiersView(tiers: { tenureYears: number; roiMin: Prisma.Decimal; roiMax: Prisma.Decimal }[]) {
  return [...tiers]
    .sort((a, b) => a.tenureYears - b.tenureYears)
    .map((t) => ({ tenureYears: t.tenureYears, roiMin: t.roiMin.toString(), roiMax: t.roiMax.toString() }));
}

/** Replaces a package's whole set of tiers inside the caller's transaction. */
export async function replaceRoiTiers(tx: Prisma.TransactionClient, packageId: string, tiers: { tenureYears: number; roiMin: string; roiMax: string }[]) {
  await tx.packageRoiTier.deleteMany({ where: { packageId } });
  if (tiers.length > 0) {
    await tx.packageRoiTier.createMany({
      data: tiers.map((t) => ({ packageId, tenureYears: t.tenureYears, roiMin: t.roiMin, roiMax: t.roiMax })),
    });
  }
}

/**
 * Records a change of terms: the audit entry and the notification rows, in the caller's transaction. Returns
 * the notification ids for the caller to dispatch once it has committed (empty when nothing changed or no
 * actor is given — every admin request passes one).
 */
export async function recordTermsChange(
  tx: Prisma.TransactionClient,
  pkg: { id: string; name: string },
  before: TermsSnapshot,
  after: TermsSnapshot,
  actor: ChangeActor | undefined,
): Promise<string[]> {
  if (!actor || JSON.stringify(before) === JSON.stringify(after)) return [];
  await auditLog(tx, {
    actor: actor.id,
    action: "package_terms_changed",
    entity: "package",
    entityId: pkg.id,
    details: { from: before, to: after, userAgent: actor.userAgent ?? null },
    ip: actor.ip ?? undefined,
  });
  const actorRow = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { email: true } });
  const recipients = await getUserIdsWithRoles(PAYMENTS_ADMIN_ROLES, tx);
  const { notificationIds } = await notifyMany(tx, {
    type: "package.terms_changed",
    userIds: recipients,
    payload: { changedByEmail: actorRow.email, packageName: pkg.name },
  });
  return notificationIds;
}
