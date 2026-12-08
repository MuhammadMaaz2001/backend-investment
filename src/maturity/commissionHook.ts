import type { Prisma } from "../generated/prisma/client";
import { adminEventActor, approvalDeciderActor } from "../investments/events";
import { clawBackForEarlyExitInTx } from "../commissions/clawback";

/**
 * Where an early exit takes back the agent commission earned on the investment (commissions/clawback.ts has the rule): only when the exit
 * takes effect inside the commission's clawback period. A commission not yet paid is reversed (MoneyFlow 7c: DR agent commission_payable /
 * CR platform bricketx_share); one already paid becomes a debt the agent owes, taken off their later payments; one in a transfer that is on
 * its way waits for that transfer to settle or fail and is then dealt with. Called, in the early exit's own transaction, at the moment the
 * exit takes effect, with the request that approved it. Returns the notifications to dispatch after the transaction commits.
 */
export async function clawBackUnpaidCommission(tx: Prisma.TransactionClient, investmentId: string, requestId?: string): Promise<string[]> {
  const actor = requestId ? await approvalDeciderActor(tx, requestId) : adminEventActor("00000000-0000-0000-0000-000000000001");
  return clawBackForEarlyExitInTx(tx, investmentId, actor);
}
