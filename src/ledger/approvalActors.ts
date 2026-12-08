import type { Prisma } from "../generated/prisma/client";
import { SYSTEM_ACTOR_ID } from "../config/constants";

/**
 * Who a ledger booking made under an approval is recorded against: `ledger_transactions.maker` (whoever raised the request) and `.checker`
 * (whoever approved it). Every posting an approval's `execute()` makes spreads this into `postTransaction`, so the general ledger shows both
 * people on each of them.
 *
 * Read from the request row (maker) and the approving decision (checker) - the decision is written before `execute()` runs, on the normal
 * path and on the super admin's direct one, where it is the same person as the maker (so both columns name the super admin). The system
 * actor is never a person: a request the system raised leaves the maker empty, which the general ledger shows as "System". Bookings made
 * by webhooks and jobs, with no approval behind them, pass neither field.
 */
export interface LedgerActors {
  maker?: string;
  checker?: string;
}

function personOrNone(userId: string | null | undefined): string | undefined {
  return userId && userId !== SYSTEM_ACTOR_ID ? userId : undefined;
}

export async function approvalLedgerActors(tx: Prisma.TransactionClient, requestId: string): Promise<LedgerActors> {
  const request = await tx.approvalRequest.findUnique({ where: { id: requestId }, select: { maker: true } });
  const decision = await tx.approvalDecision.findFirst({
    where: { approvalRequestId: requestId, decision: "approved" },
    orderBy: { createdAt: "desc" },
    select: { decidedBy: true },
  });
  return { maker: personOrNone(request?.maker), checker: personOrNone(decision?.decidedBy) };
}
