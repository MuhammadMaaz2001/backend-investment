import { Prisma } from "../generated/prisma/client";
import type { PrismaClient } from "../generated/prisma/client";
import { DEFAULT_COMMISSION_TIERS } from "../config/constants";

/**
 * Seeds the default commission tiers (config/constants.ts: 250,000 -> 2.5%, 500,000 -> 3.0%, 1,000,000 -> 4.0%, 3,000,000 -> 5.0%, above
 * 3,000,000 -> 6.0%) when none exist. Idempotent: it never touches tiers that are already there, so a tier the super admin has edited stays as
 * edited. Used by `npm run db:seed` and by the tests. Returns how many tiers it created.
 */
export async function seedDefaultTiers(db: Pick<PrismaClient, "commissionTier">): Promise<number> {
  if ((await db.commissionTier.count()) > 0) return 0;
  await db.commissionTier.createMany({
    data: DEFAULT_COMMISSION_TIERS.map((t) => ({ minAmount: new Prisma.Decimal(t.minAmount), maxAmount: t.maxAmount ? new Prisma.Decimal(t.maxAmount) : null, rate: new Prisma.Decimal(t.rate), active: true })),
  });
  return DEFAULT_COMMISSION_TIERS.length;
}
