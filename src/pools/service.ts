import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors, type ActorRef } from "../lib/actors";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../errors/AppError";
import { enqueueDispatch } from "../notifications/service";
import { lockPool, lockPoolMembers } from "./locks";
import { adminPoolActor, attachMember, detachMember, evaluatePoolReadiness, factsOf, loadMembers, recordPoolEvent, withdrawPoolApproval, type MemberRow } from "./membership";
import { compatibilityReason, ineligibleReason, maxMembersFor, memberCountMessage, poolBlockers, poolStatusLabel, requiredPoolTotal, totalPrincipal } from "./rules";
import type { AddMemberInput, CreatePoolInput, DissolvePoolInput, ListPoolsQuery, RemoveMemberInput, ReplaceMemberInput } from "./schema";
import "./activation";

/**
 * Administrators' pool management (finance_admin, admin, super_admin; no approval for creating or changing a pool - the activation approval is
 * the control). Every change runs in one transaction under the pool's lock (pools/locks.ts) and ends by checking whether the pool is now ready.
 *
 * Lock order: a member leaving, a dissolve and a reopen take the pool's lock and then its members'. Adding an investment that is not yet in the
 * pool takes THAT investment first and the pool second - the only order that cannot meet a member's own path (which takes the pool first) the
 * wrong way round, because an investment with no pool takes no pool lock anywhere.
 */

type Tx = Prisma.TransactionClient;

const POOL_INCLUDE = {
  package: { select: { id: true, name: true, isDynamic: true, tenureYears: true, minInvestment: true } },
  members: { include: { investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } } }, orderBy: { id: "asc" } },
} satisfies Prisma.InvestmentPoolInclude;
type PoolRow = Prisma.InvestmentPoolGetPayload<{ include: typeof POOL_INCLUDE }>;

function readyOf(pool: PoolRow): boolean {
  if (pool.status === "awaiting_approval") return true;
  if (pool.status !== "forming") return false;
  return poolBlockers(pool, pool.package.minInvestment, pool.members.map(factsOf)).length === 0;
}

function shapeRow(pool: PoolRow, actors: Map<string, ActorRef>) {
  return {
    id: pool.id,
    internalRef: pool.internalRef,
    status: pool.status,
    package: { id: pool.package.id, name: pool.package.name, isDynamic: pool.package.isDynamic, tenureYears: pool.package.tenureYears },
    chosenTenureYears: pool.chosenTenureYears,
    memberCount: pool.members.length,
    totalPrincipal: totalPrincipal(pool.members).toFixed(2),
    requiredTotal: requiredPoolTotal(pool.package.minInvestment).toFixed(2),
    ready: readyOf(pool),
    createdBy: actorOf(pool.createdBy, actors)!,
    createdAt: pool.createdAt.toISOString(),
    lastChangedBy: actorOf(pool.lastChangedBy, actors)!,
    lastChangedAt: pool.lastChangedAt.toISOString(),
  };
}

function shapeMember(m: MemberRow) {
  const status = m.status;
  return {
    investmentId: m.id,
    internalRef: m.internalRef,
    investor: { id: m.investor.id, fullName: m.investor.fullName, rfid: m.investor.investorRfid, email: m.investor.user.email },
    principal: m.principal.toFixed(2),
    amountReceived: m.amountReceived ? m.amountReceived.toFixed(2) : null,
    shortfall: m.amountReceived ? m.principal.minus(m.amountReceived).toFixed(2) : null,
    status,
    statusLabel: poolStatusLabel(m),
    payoutFrequency: m.payoutFrequency,
    funding: (status === "funding_shortfall" ? "short" : status === "docs_signed" || status === "pending_funding" ? "waiting_for_payment" : "funded") as "short" | "waiting_for_payment" | "funded",
  };
}

// ---------- Reads ----------

export async function listPools(query: ListPoolsQuery) {
  const status = query.status ?? undefined;
  const where: Prisma.InvestmentPoolWhereInput = {
    ...(status === undefined ? { status: { in: ["forming", "awaiting_approval"] } } : status === "all" ? {} : { status }),
    ...(query.packageId ? { packageId: query.packageId } : {}),
    ...(query.search
      ? { OR: [{ internalRef: { contains: query.search, mode: "insensitive" } }, { members: { some: { internalRef: { contains: query.search, mode: "insensitive" } } } }] }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.investmentPool.count({ where }),
    prisma.investmentPool.findMany({ where, include: POOL_INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  const actors = await resolveActors(prisma, rows.flatMap((p) => [p.createdBy, p.lastChangedBy]));
  return { pools: rows.map((p) => shapeRow(p, actors)), total, page: query.page, pageSize: query.pageSize };
}

export async function getPool(poolId: string, viewerRoles: string[]) {
  const pool = await prisma.investmentPool.findUnique({ where: { id: poolId }, include: POOL_INCLUDE });
  if (!pool) throw new NotFoundError("Pool");
  const events = await prisma.investmentPoolEvent.findMany({ where: { poolId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  const approval = await prisma.approvalRequest.findFirst({ where: { entityType: "investment_pool", entityId: poolId }, orderBy: { createdAt: "desc" }, select: { id: true, status: true } });
  const refs = new Map(pool.members.map((m) => [m.id, m.internalRef]));
  const missing = [...new Set(events.map((e) => e.investmentId).filter((id): id is string => Boolean(id) && !refs.has(id as string)))];
  if (missing.length > 0) for (const r of await prisma.investment.findMany({ where: { id: { in: missing } }, select: { id: true, internalRef: true } })) refs.set(r.id, r.internalRef);
  const actors = await resolveActors(prisma, [pool.createdBy, pool.lastChangedBy, ...events.map((e) => e.actorId)]);
  const open = pool.status === "forming" || pool.status === "awaiting_approval";
  const max = maxMembersFor(viewerRoles);
  return {
    pool: {
      ...shapeRow(pool, actors),
      members: pool.members.map(shapeMember),
      blockers: pool.status === "awaiting_approval" ? [] : poolBlockers(pool, pool.package.minInvestment, pool.members.map(factsOf)),
      maxMembers: max,
      canAddMember: open && pool.members.length < max,
      approval,
      activatedAt: pool.activatedAt ? pool.activatedAt.toISOString() : null,
      dissolvedAt: pool.dissolvedAt ? pool.dissolvedAt.toISOString() : null,
      dissolvedReason: pool.dissolvedReason,
      events: events.map((e) => ({
        id: e.id,
        type: e.type,
        investmentId: e.investmentId,
        investmentRef: e.investmentId ? (refs.get(e.investmentId) ?? null) : null,
        actor: e.actorId ? actorOf(e.actorId, actors) : null,
        actorKind: e.actorKind,
        reason: e.reason,
        createdAt: e.createdAt.toISOString(),
      })),
    },
  };
}

// ---------- Writes ----------

const INVESTMENT_WITH_INVESTOR = { investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } } } satisfies Prisma.InvestmentInclude;

async function lockInvestmentRows(tx: Tx, investmentIds: string[]): Promise<void> {
  const sorted = [...investmentIds].sort();
  await tx.$queryRaw`SELECT id FROM investments WHERE id IN (${Prisma.join(sorted.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;
}

async function loadCandidates(tx: Tx, investmentIds: string[]) {
  const rows = await tx.investment.findMany({ where: { id: { in: investmentIds } }, include: INVESTMENT_WITH_INVESTOR });
  if (rows.length !== new Set(investmentIds).size) throw new NotFoundError("Investment");
  return rows;
}

function assertMayJoin(
  candidate: MemberRow,
  pool: { packageId: string; chosenTenureYears: number | null },
  existing: { investorId: string }[],
): void {
  const poolRef = undefined;
  const ineligible = ineligibleReason(candidate, poolRef);
  if (ineligible) throw new ConflictError(ineligible);
  const incompatible = compatibilityReason(pool, { ...factsOf(candidate) }, existing);
  if (incompatible) throw new ConflictError(incompatible);
}

async function newPoolReference(tx: Tx): Promise<string> {
  const rows = await tx.$queryRaw<{ nextval: bigint }[]>`SELECT nextval('investment_pool_reference_seq') AS nextval`;
  return `BXP-${rows[0].nextval.toString()}`;
}

export async function createPool(ctx: AuditContext, roles: string[], input: CreatePoolInput) {
  if (input.investmentIds.length > maxMembersFor(roles)) throw new ForbiddenError(memberCountMessage(roles));
  const actor = adminPoolActor(ctx.actorId);
  const { poolId, notificationIds } = await prisma.$transaction(async (tx) => {
    await lockInvestmentRows(tx, input.investmentIds);
    const candidates = (await loadCandidates(tx, input.investmentIds)).sort((a, b) => a.id.localeCompare(b.id));
    // The first one chosen (as the admin listed them) sets the package and lock-in the rest must match.
    const first = candidates.find((c) => c.id === input.investmentIds[0])!;
    const pool = { packageId: first.packageId, chosenTenureYears: first.chosenTenureYears };
    const accepted: MemberRow[] = [];
    for (const c of candidates) {
      assertMayJoin(c, pool, accepted);
      accepted.push(c);
    }
    const now = new Date();
    const created = await tx.investmentPool.create({
      data: { internalRef: await newPoolReference(tx), packageId: pool.packageId, chosenTenureYears: pool.chosenTenureYears, status: "forming", createdBy: actor.id, createdAt: now, lastChangedBy: actor.id, lastChangedAt: now, updatedAt: now },
    });
    await lockPool(tx, created.id);
    await recordPoolEvent(tx, { poolId: created.id, type: "created", actor });
    await auditLog(tx, { actor: actor.id, action: "investment_pool_created", entity: "investment_pool", entityId: created.id, details: { investmentIds: candidates.map((c) => c.id) }, ip: ctx.ip });
    for (const c of candidates) await attachMember(tx, { poolId: created.id, investmentId: c.id, actor, evaluate: false });
    return { poolId: created.id, notificationIds: await evaluatePoolReadiness(tx, created.id, actor) };
  });
  await enqueueDispatch(notificationIds);
  return getPool(poolId, roles);
}

export async function addMember(ctx: AuditContext, roles: string[], poolId: string, input: AddMemberInput) {
  const actor = adminPoolActor(ctx.actorId);
  const notificationIds = await prisma.$transaction(async (tx) => {
    // The investment first, the pool second (see the header).
    await lockInvestmentRows(tx, [input.investmentId]);
    await lockPool(tx, poolId);
    return addLocked(tx, roles, poolId, input.investmentId, actor);
  });
  await enqueueDispatch(notificationIds);
  return getPool(poolId, roles);
}

async function addLocked(tx: Tx, roles: string[], poolId: string, investmentId: string, actor: ReturnType<typeof adminPoolActor>): Promise<string[]> {
  const pool = await tx.investmentPool.findUnique({ where: { id: poolId } });
  if (!pool) throw new NotFoundError("Pool");
  if (pool.status !== "forming" && pool.status !== "awaiting_approval") throw new ConflictError(pool.status === "active" ? "This pool is already active, so its investments cannot change." : "This pool has been dissolved.");
  await lockPoolMembers(tx, poolId);
  const members = await loadMembers(tx, poolId);
  if (members.length >= maxMembersFor(roles)) {
    throw members.length >= 4 ? new ConflictError("A pool holds at most 4 investments.") : new ForbiddenError(memberCountMessage(roles));
  }
  const [candidate] = await loadCandidates(tx, [investmentId]);
  assertMayJoin(candidate, pool, members);
  return attachMember(tx, { poolId, investmentId, actor });
}

export async function removeMember(ctx: AuditContext, roles: string[], poolId: string, investmentId: string, input: RemoveMemberInput) {
  const actor = adminPoolActor(ctx.actorId);
  const notificationIds = await prisma.$transaction(async (tx) => {
    await lockPool(tx, poolId);
    const pool = await tx.investmentPool.findUnique({ where: { id: poolId } });
    if (!pool) throw new NotFoundError("Pool");
    if (pool.status !== "forming" && pool.status !== "awaiting_approval") throw new ConflictError("This pool is no longer open, so its investments cannot change.");
    await lockPoolMembers(tx, poolId);
    const inPool = await tx.investment.count({ where: { id: investmentId, poolId } });
    if (inPool === 0) throw new NotFoundError("That investment is not in this pool");
    return detachMember(tx, { poolId, investmentId, actor, reason: input.reason });
  });
  await enqueueDispatch(notificationIds);
  return getPool(poolId, roles);
}

export async function replaceMember(ctx: AuditContext, roles: string[], poolId: string, input: ReplaceMemberInput) {
  if (input.removeInvestmentId === input.addInvestmentId) throw new BadRequestError("Choose a different investment to put in its place");
  const actor = adminPoolActor(ctx.actorId);
  const notificationIds = await prisma.$transaction(async (tx) => {
    // The incoming investment first, then the pool, then the outgoing member (see the header).
    await lockInvestmentRows(tx, [input.addInvestmentId]);
    await lockPool(tx, poolId);
    const pool = await tx.investmentPool.findUnique({ where: { id: poolId } });
    if (!pool) throw new NotFoundError("Pool");
    if (pool.status !== "forming" && pool.status !== "awaiting_approval") throw new ConflictError("This pool is no longer open, so its investments cannot change.");
    await lockPoolMembers(tx, poolId);
    if ((await tx.investment.count({ where: { id: input.removeInvestmentId, poolId } })) === 0) throw new NotFoundError("The investment to replace is not in this pool");
    const remaining = (await loadMembers(tx, poolId)).filter((m) => m.id !== input.removeInvestmentId);
    const [candidate] = await loadCandidates(tx, [input.addInvestmentId]);
    assertMayJoin(candidate, pool, remaining);
    const out = await detachMember(tx, { poolId, investmentId: input.removeInvestmentId, actor, reason: input.reason, evaluate: false });
    const inn = await attachMember(tx, { poolId, investmentId: input.addInvestmentId, actor });
    return [...out, ...inn];
  });
  await enqueueDispatch(notificationIds);
  return getPool(poolId, roles);
}

export async function dissolvePool(ctx: AuditContext, roles: string[], poolId: string, input: DissolvePoolInput) {
  const actor = adminPoolActor(ctx.actorId);
  await prisma.$transaction(async (tx) => {
    await lockPool(tx, poolId);
    const pool = await tx.investmentPool.findUnique({ where: { id: poolId } });
    if (!pool) throw new NotFoundError("Pool");
    if (pool.status !== "forming" && pool.status !== "awaiting_approval") throw new ConflictError(pool.status === "active" ? "This pool is already active and cannot be dissolved." : "This pool has already been dissolved.");
    await withdrawPoolApproval(tx, poolId, actor, "The pool was dissolved.");
    await lockPoolMembers(tx, poolId);
    for (const m of await loadMembers(tx, poolId)) await detachMember(tx, { poolId, investmentId: m.id, actor, reason: input.reason, evaluate: false });
    const now = new Date();
    await tx.investmentPool.update({ where: { id: poolId }, data: { status: "dissolved", dissolvedAt: now, dissolvedReason: input.reason, lastChangedBy: actor.id, lastChangedAt: now, updatedAt: now } });
    await recordPoolEvent(tx, { poolId, type: "dissolved", actor, reason: input.reason });
    await auditLog(tx, { actor: actor.id, action: "investment_pool_dissolved", entity: "investment_pool", entityId: poolId, details: {}, ip: ctx.ip });
  });
  return getPool(poolId, roles);
}

/** After the activation approval was REJECTED: asks for approval again (the members are put back and the pool checked afresh). */
export async function reopenPool(ctx: AuditContext, roles: string[], poolId: string) {
  const actor = adminPoolActor(ctx.actorId);
  const notificationIds = await prisma.$transaction(async (tx) => {
    await lockPool(tx, poolId);
    const pool = await tx.investmentPool.findUnique({ where: { id: poolId } });
    if (!pool) throw new NotFoundError("Pool");
    if (pool.status !== "awaiting_approval") throw new ConflictError("Only a pool whose activation was turned down can be reopened.");
    if ((await tx.approvalRequest.count({ where: { entityType: "investment_pool", entityId: poolId, action: "activate", status: "pending" } })) > 0) {
      throw new ConflictError("This pool's activation request is still waiting for a decision.");
    }
    await withdrawPoolApproval(tx, poolId, actor, "The activation request was turned down; the pool was reopened.");
    await recordPoolEvent(tx, { poolId, type: "reopened", actor });
    await auditLog(tx, { actor: actor.id, action: "investment_pool_reopened", entity: "investment_pool", entityId: poolId, details: {}, ip: ctx.ip });
    return evaluatePoolReadiness(tx, poolId, actor);
  });
  await enqueueDispatch(notificationIds);
  return getPool(poolId, roles);
}
