import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { ConflictError, NotFoundError } from "../errors/AppError";
import { PLATFORM_CURRENCY } from "../config/constants";
import { registerApprovalAction, NULL_APPROVAL_SUBJECT, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { activateInvestmentInTx, ACTIVATION_APPROVER_ROLES } from "../investments/activation";
import { fundingDifferenceView } from "../investments/fundingGap";
import { enqueueInvestmentCertificate } from "../jobs/statements";
import { SYSTEM_POOL_ACTOR, loadMembers, recordPoolEvent } from "./membership";
import { lockPool, lockPoolMembers } from "./locks";
import { poolFingerprint, requiredPoolTotal, totalPrincipal } from "./rules";

/**
 * The "investment_pool:activate" approval: ONE decision activates every investment in a pool. `execute()` runs inside the approval's own
 * transaction and activates each member with the exact body a single activation runs (investments/activation.ts's activateInvestmentInTx),
 * so each member keeps its own principal, its own postings (a covered shortfall, a set-aside overpayment, the deployment), its own dates,
 * RFID and notice. The pool posts nothing of its own. If any member cannot be activated the whole decision rolls back: nothing is half done.
 *
 * Raised only by the system, when the last member's money arrives or a membership change makes the pool ready (pools/membership.ts's
 * evaluatePoolReadiness). Whoever created the pool or last changed its members cannot approve it (`excludedDeciders`, read from the payload
 * fixed at raise); the super admin may, with the step-up code like any direct money action.
 */

const POOL_RAISER_ROLES = ["finance_admin", "admin", "super_admin", "system"];

interface PoolRequestPayload {
  poolId?: string;
  memberIds?: string[];
  createdBy?: string;
  lastChangedBy?: string;
}

async function activatePool(tx: Prisma.TransactionClient, ctx: ApprovalExecutionContext): Promise<{ notificationIds?: string[]; afterCommit?: () => Promise<void> } | void> {
  const poolId = ctx.entityId;
  await lockPool(tx, poolId);
  const pool = await tx.investmentPool.findUnique({ where: { id: poolId }, include: { package: true } });
  if (!pool) throw new NotFoundError("Pool");
  if (pool.status !== "awaiting_approval") throw new ConflictError("This pool is not waiting to be activated, so it cannot be activated.");

  await lockPoolMembers(tx, poolId);
  const members = await loadMembers(tx, poolId);
  const asked = [...((ctx.payload as PoolRequestPayload | null)?.memberIds ?? [])].sort();
  const actual = members.map((m) => m.id).sort();
  if (asked.length !== actual.length || asked.some((id, i) => id !== actual[i])) {
    throw new ConflictError("The investments in this pool have changed since the approval was requested, so it cannot be approved. It will be requested again.");
  }
  if (members.length < 2) throw new ConflictError("A pool needs at least 2 investments to be activated.");
  const required = requiredPoolTotal(pool.package.minInvestment);
  if (totalPrincipal(members).lt(required)) throw new ConflictError(`The pool totals less than the $${required.toFixed(2)} it needs, so it cannot be activated.`);
  for (const m of members) {
    if (m.packageId !== pool.packageId) throw new ConflictError(`Investment ${m.internalRef} is not in this pool's package.`);
    if ((m.chosenTenureYears ?? null) !== (pool.chosenTenureYears ?? null)) throw new ConflictError(`Investment ${m.internalRef} does not share the pool's lock-in period.`);
    if (m.status !== "pending_approval") throw new ConflictError(`Investment ${m.internalRef} is not waiting for activation, so the pool cannot be activated.`);
  }

  const notificationIds: string[] = [];
  for (const m of members) await activateInvestmentInTx(tx, m.id, ctx.requestId, notificationIds);

  const now = new Date();
  await tx.investmentPool.update({ where: { id: poolId }, data: { status: "active", activatedAt: now, updatedAt: now } });
  const decision = await tx.approvalDecision.findFirst({ where: { approvalRequestId: ctx.requestId, decision: "approved" }, orderBy: { createdAt: "desc" }, select: { decidedBy: true } });
  const actor = decision ? { kind: "admin" as const, id: decision.decidedBy } : SYSTEM_POOL_ACTOR;
  await recordPoolEvent(tx, { poolId, type: "activated", actor, metadata: { approvalRequestId: ctx.requestId, members: members.length } });
  await auditLog(tx, { actor: actor.id, action: "investment_pool_activated", entity: "investment_pool", entityId: poolId, details: { approvalRequestId: ctx.requestId, investmentIds: actual } });
  // Each member's investment confirmation is written by a background job once this has committed.
  return {
    notificationIds,
    afterCommit: async () => {
      for (const id of actual) await enqueueInvestmentCertificate(id);
    },
  };
}

async function computePoolFingerprint(tx: Prisma.TransactionClient, poolId: string): Promise<string> {
  const pool = await tx.investmentPool.findUnique({ where: { id: poolId }, select: { status: true } });
  if (!pool) return "missing";
  const members = await tx.investment.findMany({ where: { poolId }, select: { id: true, status: true, principal: true, amountReceived: true } });
  return poolFingerprint(pool, members);
}

export async function resolvePoolSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const pools = await db.investmentPool.findMany({
    where: { id: { in: entries.map((e) => e.entityId) } },
    include: { package: { select: { name: true } }, members: { select: { principal: true } } },
  });
  const byId = new Map(pools.map((p) => [p.id, p]));
  const result = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const pool = byId.get(entry.entityId);
    if (!pool) continue;
    result.set(entry.key, {
      ...NULL_APPROVAL_SUBJECT,
      // Several investors, so no single one is named: the pool is the subject.
      investorName: `Pool ${pool.internalRef} (${pool.members.length} investments)`,
      internalRef: pool.internalRef,
      packageName: pool.package.name,
      amount: totalPrincipal(pool.members).toFixed(2),
      currency: PLATFORM_CURRENCY,
    });
  }
  return result;
}

async function describePool(poolId: string): Promise<Record<string, unknown> | null> {
  const pool = await prisma.investmentPool.findUnique({ where: { id: poolId }, include: { package: { select: { name: true, minInvestment: true } } } });
  if (!pool) return null;
  const members = await loadMembers(prisma, poolId);
  const actors = await resolveActors(prisma, [pool.createdBy, pool.lastChangedBy]);
  return {
    poolRef: pool.internalRef,
    poolStatus: pool.status,
    packageName: pool.package.name,
    total: totalPrincipal(members).toFixed(2),
    requiredTotal: requiredPoolTotal(pool.package.minInvestment).toFixed(2),
    // Who prepared the pool: neither of them can approve it (the super admin excepted).
    createdBy: actorOf(pool.createdBy, actors),
    lastChangedBy: actorOf(pool.lastChangedBy, actors),
    lastChangedAt: pool.lastChangedAt.toISOString(),
    members: members.map((m) => ({
      investmentRef: m.internalRef,
      investorName: m.investor.fullName,
      investorRfid: m.investor.investorRfid,
      principal: m.principal.toFixed(2),
      amountReceived: m.amountReceived ? m.amountReceived.toFixed(2) : null,
      fundingGap: m.amountReceived ? fundingDifferenceView(m.principal, m.amountReceived) : null,
      status: m.status,
    })),
  };
}

registerApprovalAction({
  entityType: "investment_pool",
  action: "activate",
  movesMoney: true,
  summary:
    "Deploys the committed principal of every investment in a pool of funded investments across its package's category allocations and locks them in together, starting each one's tenure clock. Each investment keeps its own principal and returns.",
  raiserRoles: POOL_RAISER_ROLES,
  approverRoles: ACTIVATION_APPROVER_ROLES,
  excludedDeciders: {
    ids: (payload) => {
      const p = (payload ?? {}) as PoolRequestPayload;
      return [p.createdBy, p.lastChangedBy].filter((id): id is string => typeof id === "string");
    },
    viewerReason: "you created this pool or last changed its members",
    errorMessage: "The administrator who created this pool or last changed its members cannot approve its activation. Another administrator must.",
  },
  computeFingerprint: computePoolFingerprint,
  describe: (entityId) => describePool(entityId),
  resolveSubjects: resolvePoolSubjects,
  raiseNotificationType: "pools.awaiting_activation",
  execute: activatePool,
});
