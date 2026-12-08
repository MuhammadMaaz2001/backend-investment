import type { Prisma } from "../generated/prisma/client";

/**
 * The pool's lock, and the order every path takes its locks in so a pool can never deadlock against the deposits of its members.
 *
 * A pool is changed by several kinds of transaction at once: a member's deposit arriving (the webhook), a reversal or un-match, a refund being
 * raised or approved, an admin adding/removing/replacing a member, and the approval that activates the pool. They all agree on ONE order:
 *
 *   1. the pool's pending activation request (if one is pending), then
 *   2. the pool's advisory lock, then
 *   3. the member investments, in id order.
 *
 * `payments/detach.ts`'s `lockInvestment` (the lock every deposit, reversal, un-match and refund path already takes) does 1 and 2 for an investment
 * that belongs to a pool before it locks the investment row, which is how a member's path ends up in this order without knowing about pools.
 * Deciding the pool's request takes 1 first by the approvals framework itself. The one path that adds a member the other way round (an admin adding
 * an investment that is not yet in the pool) locks that investment first and the pool second: safe, because an investment with no pool takes
 * no pool lock anywhere, so nobody can hold the pool while waiting for it (pools/membership.ts's `addMember`).
 */

const POOL_LOCK_NAMESPACE = 7101;

/** Locks the pool: its pending activation request first, then its advisory lock. Held until the transaction ends. */
export async function lockPool(tx: Prisma.TransactionClient, poolId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM approval_requests
    WHERE entity_type = 'investment_pool' AND action = 'activate' AND entity_id = ${poolId}::uuid AND status = 'pending'
    FOR UPDATE`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${POOL_LOCK_NAMESPACE}::int, hashtext(${poolId}))`;
}

/** Whether THIS transaction holds the pool's advisory lock. */
export async function holdsPoolLock(tx: Prisma.TransactionClient, poolId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()
      AND classid::bigint = ${POOL_LOCK_NAMESPACE}::bigint
      AND objid::bigint = (hashtext(${poolId})::bigint & 4294967295)
      AND objsubid = 2`;
  return (rows[0]?.n ?? 0) > 0;
}

/** A pool's membership is only ever changed under its lock; a change made without it is a programming error, not a condition to recover from. */
export async function assertPoolLockHeld(tx: Prisma.TransactionClient, poolId: string): Promise<void> {
  if (!(await holdsPoolLock(tx, poolId))) {
    throw new Error("A pool was changed without its lock held (pools/locks.ts): take the investment through lockInvestment first.");
  }
}

/** Locks every investment of the pool in id order (the pool's own lock must already be held). Returns their ids. */
export async function lockPoolMembers(tx: Prisma.TransactionClient, poolId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM investments WHERE pool_id = ${poolId}::uuid ORDER BY id FOR UPDATE`;
  return rows.map((r) => r.id);
}
