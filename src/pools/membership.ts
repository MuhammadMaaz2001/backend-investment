import { Prisma } from "../generated/prisma/client";
import type { InvestmentPoolEventType, InvestmentStatus } from "../generated/prisma/client";
import { auditLog } from "../lib/auditLog";
import type { prisma } from "../lib/prisma";
import { ConflictError } from "../errors/AppError";
import { SYSTEM_ACTOR_ID } from "../config/constants";
import { adminEventActor, SYSTEM_EVENT_ACTOR, transitionInvestment, type InvestmentEventActor } from "../investments/events";
import { cancelPendingRequestsInTx, raiseApprovalRequestInTx } from "../approvals/service";
import { notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { assertPoolLockHeld, lockPoolMembers } from "./locks";
import { poolBlockers, totalPrincipal, type PoolMemberFacts } from "./rules";

/**
 * Everything that changes a pool's membership or its stage, as functions of the caller's transaction. The caller holds the pool's lock
 * (pools/locks.ts) before calling any of them; each asserts it. Notifications are returned as ids, for the caller to dispatch after commit.
 *
 * The stages: a pool is `forming` while members come and go. The moment it is READY (2+ members, every member's money in, the total reached)
 * its members move to `pending_approval` and ONE approval is raised for the whole pool (`awaiting_approval`). Any change to the pool's members
 * or to a member's money while that request is pending withdraws the request, puts the members back to "funded, waiting for pool" and the pool
 * back to `forming`, and the readiness check runs again.
 */

type Tx = Prisma.TransactionClient;

/** Who did it: an administrator (their user id), or the system (a webhook, a refund, a bank reversal). */
export interface PoolActor {
  kind: "admin" | "system";
  id: string;
}
export const SYSTEM_POOL_ACTOR: PoolActor = { kind: "system", id: SYSTEM_ACTOR_ID };
export const adminPoolActor = (id: string): PoolActor => ({ kind: "admin", id });

export function investmentActorOf(actor: PoolActor): InvestmentEventActor {
  return actor.kind === "system" ? SYSTEM_EVENT_ACTOR : adminEventActor(actor.id);
}

export async function recordPoolEvent(
  tx: Tx,
  input: { poolId: string; investmentId?: string | null; type: InvestmentPoolEventType; actor: PoolActor; reason?: string | null; metadata?: Prisma.InputJsonObject },
): Promise<void> {
  await tx.investmentPoolEvent.create({
    data: {
      poolId: input.poolId,
      investmentId: input.investmentId ?? null,
      type: input.type,
      actorId: input.actor.id,
      actorKind: input.actor.kind,
      reason: input.reason ?? null,
      metadata: input.metadata ?? {},
      createdAt: new Date(),
    },
  });
}

const MEMBER_INCLUDE = { investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } } } satisfies Prisma.InvestmentInclude;
export type MemberRow = Prisma.InvestmentGetPayload<{ include: typeof MEMBER_INCLUDE }>;

export async function loadMembers(tx: Tx | typeof prisma, poolId: string): Promise<MemberRow[]> {
  return tx.investment.findMany({ where: { poolId }, include: MEMBER_INCLUDE, orderBy: { id: "asc" } });
}

export function factsOf(m: MemberRow): PoolMemberFacts {
  return {
    id: m.id,
    internalRef: m.internalRef,
    investorId: m.investorId,
    investorName: m.investor.fullName,
    packageId: m.packageId,
    chosenTenureYears: m.chosenTenureYears,
    principal: m.principal,
    amountReceived: m.amountReceived,
    status: m.status,
  };
}

/**
 * Takes the pool's pending activation request back, puts the members that were waiting on it back to "funded, waiting for pool" and the pool
 * back to forming. Does nothing (returns false) unless the pool is awaiting its approval. A request that was already decided (rejected) has
 * nothing left to cancel, but the members and the pool are put back all the same.
 */
export async function withdrawPoolApproval(tx: Tx, poolId: string, actor: PoolActor, reason: string): Promise<boolean> {
  await assertPoolLockHeld(tx, poolId);
  const pool = await tx.investmentPool.findUniqueOrThrow({ where: { id: poolId } });
  if (pool.status !== "awaiting_approval") return false;
  await cancelPendingRequestsInTx(tx, { entityType: "investment_pool", action: "activate", entityId: poolId }, reason, actor.id);
  await lockPoolMembers(tx, poolId);
  for (const m of await loadMembers(tx, poolId)) {
    await transitionInvestment(tx, {
      investmentId: m.id,
      from: ["pending_approval"],
      to: "funding_received",
      type: "pool_approval_withdrawn",
      actor: investmentActorOf(actor),
      metadata: { poolId },
    });
  }
  await tx.investmentPool.update({ where: { id: poolId }, data: { status: "forming", updatedAt: new Date() } });
  await recordPoolEvent(tx, { poolId, type: "approval_withdrawn", actor, reason });
  return true;
}

/**
 * If a forming pool can be activated now, moves its members to pending_approval and raises the ONE approval for it. Returns the notice ids.
 * Ready means: 2+ members, every member's money in (a gap the company absorbs is fine; one beyond it holds the pool), and the total reached.
 */
export async function evaluatePoolReadiness(tx: Tx, poolId: string, actor: PoolActor): Promise<string[]> {
  await assertPoolLockHeld(tx, poolId);
  const pool = await tx.investmentPool.findUniqueOrThrow({ where: { id: poolId }, include: { package: true } });
  if (pool.status !== "forming") return [];
  await lockPoolMembers(tx, poolId);
  const members = await loadMembers(tx, poolId);
  if (poolBlockers(pool, pool.package.minInvestment, members.map(factsOf)).length > 0) return [];

  for (const m of members) {
    const moved = await transitionInvestment(tx, {
      investmentId: m.id,
      from: ["funding_received"],
      to: "pending_approval",
      type: "awaiting_approval",
      actor: investmentActorOf(actor),
      metadata: { poolId, amountReceived: m.amountReceived?.toFixed(2) ?? null, committedPrincipal: m.principal.toFixed(2) },
    });
    if (!moved.changed) throw new ConflictError(`Investment ${m.internalRef} changed while the pool was being made ready. Please try again.`);
  }
  await tx.investmentPool.update({ where: { id: poolId }, data: { status: "awaiting_approval", updatedAt: new Date() } });
  await recordPoolEvent(tx, { poolId, type: "ready", actor, metadata: { members: members.length } });

  const total = totalPrincipal(members);
  const raised = await raiseApprovalRequestInTx(
    tx,
    SYSTEM_ACTOR_ID,
    ["system"],
    {
      entityType: "investment_pool",
      action: "activate",
      entityId: poolId,
      requestedAmount: total.toFixed(2),
      // Who built the pool and who last changed it: the framework refuses either of them (but not the super admin) the approval.
      payload: { poolId, internalRef: pool.internalRef, memberIds: members.map((m) => m.id), createdBy: pool.createdBy, lastChangedBy: pool.lastChangedBy },
      remarks: `Every investment in pool ${pool.internalRef} is funded, so the whole pool is waiting to be activated together.`,
    },
    {},
  );
  return raised.notificationIds;
}

async function touchPool(tx: Tx, poolId: string, actor: PoolActor): Promise<void> {
  const now = new Date();
  await tx.investmentPool.update({
    where: { id: poolId },
    // Only a person counts as having changed the pool: a payment returned by the bank is not someone to keep from approving.
    data: actor.kind === "admin" ? { lastChangedBy: actor.id, lastChangedAt: now, updatedAt: now } : { updatedAt: now },
  });
}

/** Puts an investment in a pool. The caller has checked it may join. */
export async function attachMember(tx: Tx, input: { poolId: string; investmentId: string; actor: PoolActor; evaluate?: boolean }): Promise<string[]> {
  await assertPoolLockHeld(tx, input.poolId);
  await withdrawPoolApproval(tx, input.poolId, input.actor, "A member was added to the pool, so the activation request no longer matches it.");
  const moved = await tx.investment.updateMany({ where: { id: input.investmentId, poolId: null }, data: { poolId: input.poolId, poolWaitAlertedAt: null } });
  if (moved.count === 0) throw new ConflictError("That investment is already in a pool. Please try again.");
  await recordPoolEvent(tx, { poolId: input.poolId, investmentId: input.investmentId, type: "member_added", actor: input.actor });
  await auditLog(tx, { actor: input.actor.id, action: "investment_pool_member_added", entity: "investment_pool", entityId: input.poolId, details: { investmentId: input.investmentId } });
  await touchPool(tx, input.poolId, input.actor);
  return input.evaluate === false ? [] : evaluatePoolReadiness(tx, input.poolId, input.actor);
}

/** Takes an investment out of its pool (it goes back to Unassigned, still agreeing to be pooled). `automatic`: a refund or a bank reversal did it. */
export async function detachMember(
  tx: Tx,
  input: { poolId: string; investmentId: string; actor: PoolActor; reason: string; automatic?: boolean; evaluate?: boolean },
): Promise<string[]> {
  await assertPoolLockHeld(tx, input.poolId);
  await withdrawPoolApproval(tx, input.poolId, input.actor, "A member left the pool, so the activation request no longer matches it.");
  const moved = await tx.investment.updateMany({ where: { id: input.investmentId, poolId: input.poolId }, data: { poolId: null } });
  if (moved.count === 0) throw new ConflictError("That investment is not in this pool.");
  await recordPoolEvent(tx, { poolId: input.poolId, investmentId: input.investmentId, type: "member_removed", actor: input.actor, reason: input.reason, metadata: input.automatic ? { automatic: true } : {} });
  await auditLog(tx, { actor: input.actor.id, action: "investment_pool_member_removed", entity: "investment_pool", entityId: input.poolId, details: { investmentId: input.investmentId, automatic: Boolean(input.automatic) } });
  await touchPool(tx, input.poolId, input.actor);

  const notificationIds: string[] = [];
  if (input.automatic) {
    // Nobody is working on this pool right now, and nothing in an approval queue shows it needs a replacement.
    notificationIds.push(...(await notifyMany(tx, { type: "pools.member_left", userIds: await getPaymentsAdminRecipientUserIds(tx), payload: { poolId: input.poolId } })).notificationIds);
  }
  if (input.evaluate !== false) notificationIds.push(...(await evaluatePoolReadiness(tx, input.poolId, input.actor)));
  return notificationIds;
}

/**
 * What a pooled member's change of status means for its pool; called by `transitionInvestment` (investments/events.ts) under the pool's lock.
 * The pool's history names the system: a refund or a bank reversal moved the investment, no person touched the pool.
 */
export async function handlePooledMemberTransition(tx: Tx, investment: { id: string; poolId: string | null }, to: InvestmentStatus): Promise<void> {
  if (!investment.poolId) return;
  await assertPoolLockHeld(tx, investment.poolId);
  const pool = await tx.investmentPool.findUnique({ where: { id: investment.poolId } });
  if (!pool || pool.status === "active" || pool.status === "dissolved") return;
  if (to === "cancelled" || to === "funding_reversed") {
    await detachMember(tx, {
      poolId: pool.id,
      investmentId: investment.id,
      actor: SYSTEM_POOL_ACTOR,
      reason: to === "cancelled" ? "Its payment was returned to the investor, so the investment was cancelled." : "The bank took its payment back.",
      automatic: true,
    });
  } else {
    // Its money is no longer in (un-matched) or no longer enough: the pool cannot be activated as it stood.
    await withdrawPoolApproval(tx, pool.id, SYSTEM_POOL_ACTOR, "A member's payment changed, so the activation request no longer matches the pool.");
  }
}
