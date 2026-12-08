import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { PACKAGE_HOLDING_STATUSES } from "../config/constants";

/**
 * Who may read a category's projects and their updates: THE one rule (projects, project updates, the latest-updates strip and the
 * notification all use it). A person holds a category when one of their investments is signed or later (PACKAGE_HOLDING_STATUSES: never a
 * draft, cancelled, withdrawn or reversed one) AND either its package allocates to the category today, or the investment's own allocation
 * snapshot names it (so taking the category off the package later never hides where that investor's money already went).
 */

type Db = Prisma.TransactionClient | typeof prisma;

const holdingInvestment = (categoryId?: string): Prisma.InvestmentWhereInput => ({
  status: { in: [...PACKAGE_HOLDING_STATUSES] },
  OR: [
    { package: { packageAllocations: { some: categoryId ? { categoryId } : {} } } },
    { allocations: { some: categoryId ? { categoryId } : {} } },
  ],
});

/** Whether this user holds the category, by their own account. */
export async function userHoldsCategory(userId: string, categoryId: string): Promise<boolean> {
  const held = await prisma.investment.count({ where: { ...holdingInvestment(categoryId), investor: { userId } } });
  return held > 0;
}

/** Every category this user holds. */
export async function heldCategoryIds(userId: string): Promise<string[]> {
  const investments = await prisma.investment.findMany({
    where: { ...holdingInvestment(), investor: { userId } },
    select: { package: { select: { packageAllocations: { select: { categoryId: true } } } }, allocations: { select: { categoryId: true } } },
  });
  const ids = new Set<string>();
  for (const i of investments) {
    for (const a of i.package.packageAllocations) ids.add(a.categoryId);
    for (const a of i.allocations) ids.add(a.categoryId);
  }
  return [...ids];
}

/** Every user who holds the category, on an active account: who a published project update tells. */
export async function categoryHolderUserIds(db: Db, categoryId: string): Promise<string[]> {
  const holders = await db.investment.findMany({
    where: { ...holdingInvestment(categoryId), investor: { user: { status: "active" } } },
    select: { investor: { select: { userId: true } } },
    distinct: ["investorId"],
  });
  return holders.map((h) => h.investor.userId);
}
