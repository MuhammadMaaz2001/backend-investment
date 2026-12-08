import type { Prisma } from "../generated/prisma/client";
import type { prisma } from "../lib/prisma";

type Db = Prisma.TransactionClient | typeof prisma;

// The ledger transaction types that put a deposit into, and take it out of, suspense — each sourced
// to the deposit's reconciliation. A deposit can go in more than once (held, matched to an
// investment, then unmatched and held again), so "is it held" is the net of the two, not whether one
// of them exists.
const HOLD_TYPES = ["deposit_held_in_suspense"];
const CLEAR_TYPES = ["deposit_suspense_released", "deposit_reversed_from_suspense"];

/** True while the deposit's suspense holds outnumber the entries that cleared them: held, never
 * cleared — or held again after an unmatch. A refund's own entries are deliberately not counted: a
 * deposit being refunded is tracked by its reconciliation status, not here. */
export async function isDepositHeldInSuspense(db: Db, reconciliationId: string): Promise<boolean> {
  const rows = await db.ledgerTransaction.groupBy({
    by: ["type"],
    where: { sourceType: "reconciliation", sourceId: reconciliationId, type: { in: [...HOLD_TYPES, ...CLEAR_TYPES] } },
    _count: { _all: true },
  });
  const count = (types: string[]) => rows.filter((r) => types.includes(r.type)).reduce((sum, r) => sum + r._count._all, 0);
  return count(HOLD_TYPES) > count(CLEAR_TYPES);
}
