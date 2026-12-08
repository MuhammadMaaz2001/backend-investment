import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { auditLog, type AuditContext } from "../../lib/auditLog";
import { actorOf, resolveActors } from "../../lib/actors";
import { PACKAGE_PERFORMANCE_MIN_INVESTORS_DEFAULT } from "../../config/constants";
import type { SavePerformanceSettingsInput } from "./schema";

/**
 * The one platform-wide setting of historical performance (package_performance_settings: one row, absent until first saved, NULL meaning the
 * default): the fewest distinct investors a year must have been credited to before its figure can be raised or approved. The super admin alone
 * changes it (the route's guard); every change is audited with the old and new value. It never touches a figure already raised or published.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export async function getPerformanceSettings(db: Db = prisma) {
  const row = await db.packagePerformanceSettings.findFirst({ where: { id: true } });
  return { minInvestors: row?.minInvestors ?? PACKAGE_PERFORMANCE_MIN_INVESTORS_DEFAULT, updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null };
}

export async function performanceSettingsView() {
  const s = await getPerformanceSettings();
  const actors = await resolveActors(prisma, [s.updatedBy]);
  return {
    settings: {
      minInvestors: s.minInvestors,
      defaultMinInvestors: PACKAGE_PERFORMANCE_MIN_INVESTORS_DEFAULT,
      updatedAt: s.updatedAt ? s.updatedAt.toISOString() : null,
      updatedBy: actorOf(s.updatedBy, actors),
    },
  };
}

export async function savePerformanceSettings(ctx: AuditContext, input: SavePerformanceSettingsInput) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"package_performance_settings"}))`;
    const before = await getPerformanceSettings(tx);
    const now = new Date();
    // null goes back to the default (stored as NULL, so a later change of the default applies).
    await tx.packagePerformanceSettings.upsert({
      where: { id: true },
      create: { id: true, minInvestors: input.minInvestors, updatedBy: ctx.actorId, updatedAt: now },
      update: { minInvestors: input.minInvestors, updatedBy: ctx.actorId, updatedAt: now },
    });
    const after = input.minInvestors ?? PACKAGE_PERFORMANCE_MIN_INVESTORS_DEFAULT;
    await auditLog(tx, {
      actor: ctx.actorId,
      action: "package_performance_settings_changed",
      entity: "package_performance_settings",
      details: { from: { minInvestors: before.minInvestors }, to: { minInvestors: after, isDefault: input.minInvestors === null } },
      ip: ctx.ip,
    });
  });
  return performanceSettingsView();
}
