import { Prisma } from "../generated/prisma/client";
import type { Investment, InvestmentEventActorKind, InvestmentEventType, InvestmentStatus } from "../generated/prisma/client";
import { NotFoundError } from "../errors/AppError";
import { SYSTEM_ACTOR_ID } from "../config/constants";

/**
 * THE one place an investment's status is written. Every change moves the status and records an
 * `investment_events` row in the caller's own transaction, with the "from" status read under the
 * investment's row lock — so an event can never be missing, never be left behind by a rolled-back
 * change, and never name a "from" status that was already stale. `tests/investments/status-write-guard.test.ts`
 * fails on any other write of `investments.status`.
 *
 * A change to the status it already holds is not a transition: nothing is recorded (other columns in
 * `data` are still applied).
 */

export interface InvestmentEventActor {
  kind: InvestmentEventActorKind;
  /** The user's id; null only where nobody can be named. */
  id: string | null;
}

export const SYSTEM_EVENT_ACTOR: InvestmentEventActor = { kind: "system", id: SYSTEM_ACTOR_ID };

export function investorEventActor(userId: string): InvestmentEventActor {
  return { kind: "investor", id: userId };
}

export function adminEventActor(userId: string): InvestmentEventActor {
  return userId === SYSTEM_ACTOR_ID ? SYSTEM_EVENT_ACTOR : { kind: "admin", id: userId };
}

/** The actor for a caller id that is either the automated system actor or an admin. */
export function actorFromCaller(callerId: string): InvestmentEventActor {
  return adminEventActor(callerId);
}

/**
 * Whoever approved an approval request — the decider, or the super admin on the direct path. Read
 * from the decision row, which the approvals framework writes before it runs the action, so an
 * action's own status change is attributed to the person who decided it, never to the system.
 */
export async function approvalDeciderActor(tx: Prisma.TransactionClient, requestId: string): Promise<InvestmentEventActor> {
  const decision = await tx.approvalDecision.findFirst({
    where: { approvalRequestId: requestId, decision: "approved" },
    orderBy: { createdAt: "desc" },
    select: { decidedBy: true },
  });
  return decision ? adminEventActor(decision.decidedBy) : SYSTEM_EVENT_ACTOR;
}

export interface TransitionInput {
  investmentId: string;
  to: InvestmentStatus;
  type: InvestmentEventType;
  actor: InvestmentEventActor;
  /** Only move if the investment currently holds one of these; otherwise nothing changes (`changed: false`). */
  from?: InvestmentStatus[];
  /** Other columns to write in the same update (amounts, dates). Never `status`. */
  data?: Omit<Prisma.InvestmentUncheckedUpdateInput, "status">;
  /** A small, plain object describing what happened. Never PII, never account details. */
  metadata?: Prisma.InputJsonObject;
}

export async function transitionInvestment(
  tx: Prisma.TransactionClient,
  input: TransitionInput,
): Promise<{ changed: boolean; investment: Investment }> {
  const rows = await tx.$queryRaw<{ status: InvestmentStatus }[]>`
    SELECT status::text AS status FROM investments WHERE id = ${input.investmentId}::uuid FOR UPDATE`;
  const current = rows[0]?.status;
  if (!current) throw new NotFoundError("Investment");

  if (input.from && !input.from.includes(current)) {
    return { changed: false, investment: await tx.investment.findUniqueOrThrow({ where: { id: input.investmentId } }) };
  }

  if (current === input.to) {
    const investment = input.data
      ? await tx.investment.update({ where: { id: input.investmentId }, data: input.data })
      : await tx.investment.findUniqueOrThrow({ where: { id: input.investmentId } });
    return { changed: false, investment };
  }

  const investment = await tx.investment.update({
    where: { id: input.investmentId },
    data: { ...input.data, status: input.to },
  });
  await tx.investmentEvent.create({
    data: {
      investmentId: input.investmentId,
      type: input.type,
      fromStatus: current,
      toStatus: input.to,
      actorId: input.actor.id,
      actorKind: input.actor.kind,
      metadata: input.metadata ?? {},
      createdAt: new Date(),
    },
  });
  // A pooled member whose payment was returned, reversed or taken back changes what its pool can do: the pool answers (pools/membership.ts).
  // Loaded when needed, not at import: pools/ depends on this file. The pool's lock is already held by the caller (`lockInvestment`).
  if (investment.poolId && POOL_RELEVANT_TARGETS.has(input.to)) {
    const { handlePooledMemberTransition } = await import("../pools/membership");
    await handlePooledMemberTransition(tx, investment, input.to);
  }
  return { changed: true, investment };
}

const POOL_RELEVANT_TARGETS = new Set<InvestmentStatus>(["cancelled", "funding_reversed", "pending_funding", "funding_shortfall"]);

/** The first event of an investment's life: it was created as a draft. Written in the same
 * transaction that creates the row. */
export async function recordInvestmentCreated(
  tx: Prisma.TransactionClient,
  investment: { id: string; status: InvestmentStatus },
  actor: InvestmentEventActor,
  metadata: Prisma.InputJsonObject = {},
): Promise<void> {
  await tx.investmentEvent.create({
    data: {
      investmentId: investment.id,
      type: "created",
      fromStatus: null,
      toStatus: investment.status,
      actorId: actor.id,
      actorKind: actor.kind,
      metadata,
      createdAt: new Date(),
    },
  });
}
