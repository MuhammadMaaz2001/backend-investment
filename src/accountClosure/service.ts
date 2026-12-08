import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, AuditContext } from "../lib/auditLog";
import { ConflictError, NotFoundError, TooManyRequestsError } from "../errors/AppError";
import { ACCOUNT_CLOSURE_ADMIN_ROLES, ACCOUNT_CLOSURE_MAX_REQUESTS_PER_DAY } from "../config/constants";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import type { RequestClosureInput } from "./schema";

/**
 * The investor's side of closing their account (the app stores require an in-app way to ask). Ownership is the session's alone: the
 * investor is resolved from the signed-in user, never from the request. Asking records a request and tells the admins; nothing about
 * the account changes until an administrator approves it (accountClosure/adminService.ts). The investor can see its status and cancel
 * it while it is pending.
 */

type RequestRow = Prisma.AccountClosureRequestGetPayload<object>;

/** What the investor sees of a request: no administrator is named. */
export function ownRequestView(row: RequestRow) {
  return {
    id: row.id,
    status: row.status,
    reason: row.reason,
    requestedAt: row.requestedAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decisionReason: row.status === "rejected" ? row.decisionReason : null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
  };
}

async function requireInvestorProfile(userId: string) {
  const profile = await prisma.investorProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!profile) throw new NotFoundError("Investor profile");
  return profile;
}

export async function getOwnRequest(userId: string) {
  await requireInvestorProfile(userId);
  const latest = await prisma.accountClosureRequest.findFirst({ where: { userId }, orderBy: [{ requestedAt: "desc" }, { id: "desc" }] });
  return { request: latest ? ownRequestView(latest) : null };
}

/** Asks for the account to be closed. A second ask while one is pending answers with that same request (nothing new is made, nobody is told twice). */
export async function requestClosure(actor: AuditContext, input: RequestClosureInput): Promise<{ created: boolean; request: ReturnType<typeof ownRequestView> }> {
  await requireInvestorProfile(actor.actorId);
  const userId = actor.actorId;

  const pending = await prisma.accountClosureRequest.findFirst({ where: { userId, status: "pending" } });
  if (pending) return { created: false, request: ownRequestView(pending) };

  // Asking, withdrawing and asking again would otherwise send the admins an email each time.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  if ((await prisma.accountClosureRequest.count({ where: { userId, requestedAt: { gte: since } } })) >= ACCOUNT_CLOSURE_MAX_REQUESTS_PER_DAY) {
    throw new TooManyRequestsError("You have made several requests today. Please try again tomorrow.", 60 * 60);
  }

  const now = new Date();
  try {
    const { row, notificationIds } = await prisma.$transaction(async (tx) => {
      const row = await tx.accountClosureRequest.create({ data: { userId, reason: input.reason ?? null, requestedAt: now, createdAt: now, updatedAt: now } });
      await auditLog(tx, { actor: userId, action: "account_closure_requested", entity: "account_closure_request", entityId: row.id, details: { reasonGiven: Boolean(input.reason) }, ip: actor.ip });
      const admins = await getUserIdsWithRoles([...ACCOUNT_CLOSURE_ADMIN_ROLES], tx);
      const { notificationIds } = await notifyMany(tx, { type: "account.closure_requested", userIds: admins, payload: { requestId: row.id } });
      return { row, notificationIds };
    });
    await enqueueDispatch(notificationIds);
    return { created: true, request: ownRequestView(row) };
  } catch (err) {
    // Two asks at the same moment: the partial unique index lets one win; the other gets that one back.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await prisma.accountClosureRequest.findFirst({ where: { userId, status: "pending" } });
      if (winner) return { created: false, request: ownRequestView(winner) };
    }
    throw err;
  }
}

/** Withdraws the investor's own pending request. */
export async function cancelOwnRequest(actor: AuditContext) {
  await requireInvestorProfile(actor.actorId);
  const now = new Date();
  const cancelled = await prisma.$transaction(async (tx) => {
    // The guard on `pending` makes this exactly-once: an administrator deciding at the same moment wins or loses cleanly.
    const done = await tx.accountClosureRequest.updateMany({ where: { userId: actor.actorId, status: "pending" }, data: { status: "cancelled", cancelledAt: now, updatedAt: now } });
    if (done.count === 0) return null;
    const row = await tx.accountClosureRequest.findFirstOrThrow({ where: { userId: actor.actorId, status: "cancelled" }, orderBy: { cancelledAt: "desc" } });
    await auditLog(tx, { actor: actor.actorId, action: "account_closure_cancelled", entity: "account_closure_request", entityId: row.id, ip: actor.ip });
    return row;
  });
  if (!cancelled) throw new ConflictError("You have no pending request to cancel.");
  return { request: ownRequestView(cancelled) };
}
