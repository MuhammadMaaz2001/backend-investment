import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { AppError, ConflictError, NotFoundError } from "../errors/AppError";
import { revokeAllFamilies } from "../security/refreshTokens";
import { adminEventActor, transitionInvestment } from "../investments/events";
import { enqueueDispatch, notify } from "../notifications/service";
import { findClosureBlockers, type ClosureBlocker } from "./blockers";
import type { ListClosuresQuery, RejectClosureInput } from "./schema";

/**
 * The administrators' side of account closure (admin and super admin). A request is decided once: approved (the account is closed) or
 * rejected (with a reason the investor reads). Nothing is deleted. Approving is refused while anything stands in the way
 * (accountClosure/blockers.ts, re-read inside the approving transaction); a closed account cannot sign in, its sessions end at once,
 * and the investor is emailed. The investor's unfinished drafts are cancelled in the same transaction (a draft is not a blocker, but
 * nobody can finish one once the account is closed).
 */

type Row = Prisma.AccountClosureRequestGetPayload<{ include: { user: { include: { investorProfile: true } } } }>;

const WITH_INVESTOR = { user: { include: { investorProfile: true } } } as const;

function investorOf(row: Row) {
  const profile = row.user.investorProfile;
  return { id: profile?.id ?? row.userId, fullName: profile?.fullName ?? "", email: row.user.email, rfid: profile?.investorRfid ?? null };
}

export async function listClosureRequests(query: ListClosuresQuery) {
  const where: Prisma.AccountClosureRequestWhereInput = query.status === "all" ? {} : { status: query.status };
  // Waiting requests oldest first (the queue to work through); a decided one newest first.
  const order: Prisma.SortOrder = query.status === "pending" ? "asc" : "desc";
  const [total, rows] = await Promise.all([
    prisma.accountClosureRequest.count({ where }),
    prisma.accountClosureRequest.findMany({
      where,
      include: WITH_INVESTOR,
      orderBy: [{ requestedAt: order }, { id: order }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);
  return {
    requests: rows.map((r) => ({ id: r.id, status: r.status, requestedAt: r.requestedAt.toISOString(), decidedAt: r.decidedAt?.toISOString() ?? null, investor: investorOf(r) })),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

async function detailOf(row: Row, blockers: ClosureBlocker[]) {
  const actors = await resolveActors(prisma, [row.decidedBy]);
  return {
    request: {
      id: row.id,
      status: row.status,
      reason: row.reason,
      requestedAt: row.requestedAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedBy: actorOf(row.decidedBy, actors),
      decisionReason: row.decisionReason,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      investor: { ...investorOf(row), accountStatus: row.user.status },
      blockers,
      canApprove: row.status === "pending" && blockers.length === 0,
    },
  };
}

async function loadRow(id: string): Promise<Row> {
  const row = await prisma.accountClosureRequest.findUnique({ where: { id }, include: WITH_INVESTOR });
  if (!row) throw new NotFoundError("Closure request");
  return row;
}

/** The request with what stands in the way, read now. Opening it is audited: it shows an investor's name, email and money. */
export async function getClosureRequest(actor: AuditContext, id: string) {
  const row = await loadRow(id);
  const blockers = row.user.investorProfile ? await prisma.$transaction((tx) => findClosureBlockers(tx, row.user.investorProfile!.id)) : [];
  await auditLog(prisma, { actor: actor.actorId, action: "account_closure_viewed", entity: "account_closure_request", entityId: id, ip: actor.ip });
  return detailOf(row, blockers);
}

export async function approveClosure(actor: AuditContext, id: string) {
  const outcome = await prisma.$transaction(async (tx) => {
    // The request is locked for the whole decision, so two administrators (or an approval and the investor's cancel) cannot both win.
    await tx.$queryRaw`SELECT id FROM account_closure_requests WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await tx.accountClosureRequest.findUnique({ where: { id }, include: WITH_INVESTOR });
    if (!row) throw new NotFoundError("Closure request");
    if (row.status !== "pending") throw new ConflictError("This request has already been decided or withdrawn.");
    const profile = row.user.investorProfile;
    if (!profile) throw new ConflictError("This account has no investor record to close.");

    await tx.$queryRaw`SELECT id FROM users WHERE id = ${row.userId}::uuid FOR UPDATE`;
    const blockers = await findClosureBlockers(tx, profile.id);
    if (blockers.length > 0) {
      throw new AppError(409, "ACCOUNT_CLOSURE_BLOCKED", "This account cannot be closed yet: something is still open. Resolve it first.", { blockers });
    }

    const now = new Date();
    // The status moves on and the token version with it: every access token stops working where the account is re-read, and refresh fails.
    await tx.user.update({ where: { id: row.userId }, data: { status: "closed", tokenVersion: { increment: 1 }, updatedAt: now } });
    await tx.accountClosureRequest.update({ where: { id }, data: { status: "approved", decidedBy: actor.actorId, decidedAt: now, updatedAt: now } });

    // Each draft moves to cancelled through the one status writer (an event, from the status read under the row lock), audited one by one.
    const drafts = await tx.investment.findMany({ where: { investorId: profile.id, status: "draft" }, select: { id: true }, orderBy: { createdAt: "asc" } });
    let cancelledDrafts = 0;
    for (const draft of drafts) {
      const moved = await transitionInvestment(tx, {
        investmentId: draft.id,
        from: ["draft"],
        to: "cancelled",
        type: "cancelled_by_account_closure",
        actor: adminEventActor(actor.actorId),
        metadata: { requestId: id },
      });
      if (!moved.changed) continue;
      cancelledDrafts += 1;
      await auditLog(tx, { actor: actor.actorId, action: "investment_cancelled_by_account_closure", entity: "investment", entityId: draft.id, details: { requestId: id, investorId: profile.id }, ip: actor.ip });
    }

    await auditLog(tx, { actor: actor.actorId, action: "account_closure_approved", entity: "account_closure_request", entityId: id, details: { userId: row.userId, investorId: profile.id, draftInvestmentsCancelled: cancelledDrafts }, ip: actor.ip });
    const { notificationIds } = await notify(tx, { type: "investor.account_closed", userId: row.userId, payload: { requestId: id } });
    return { userId: row.userId, notificationIds };
  });

  // Outside the transaction (it is Redis): the closed status above already refuses a refresh, this ends the families right now.
  await revokeAllFamilies(outcome.userId);
  await enqueueDispatch(outcome.notificationIds);
  return detailOf(await loadRow(id), []);
}

export async function rejectClosure(actor: AuditContext, id: string, input: RejectClosureInput) {
  const notificationIds = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM account_closure_requests WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await tx.accountClosureRequest.findUnique({ where: { id } });
    if (!row) throw new NotFoundError("Closure request");
    if (row.status !== "pending") throw new ConflictError("This request has already been decided or withdrawn.");
    const now = new Date();
    await tx.accountClosureRequest.update({ where: { id }, data: { status: "rejected", decidedBy: actor.actorId, decidedAt: now, decisionReason: input.reason, updatedAt: now } });
    await auditLog(tx, { actor: actor.actorId, action: "account_closure_rejected", entity: "account_closure_request", entityId: id, details: { userId: row.userId }, ip: actor.ip });
    return (await notify(tx, { type: "investor.account_closure_rejected", userId: row.userId, payload: { requestId: id } })).notificationIds;
  });
  await enqueueDispatch(notificationIds);
  const row = await loadRow(id);
  return detailOf(row, row.user.investorProfile ? await prisma.$transaction((tx) => findClosureBlockers(tx, row.user.investorProfile!.id)) : []);
}
