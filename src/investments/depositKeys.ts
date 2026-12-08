import type { Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient;

/**
 * How a deposit's "funds received" ledger posting is found again — by the ledger's own idempotency
 * key, so nothing about it has to be stored on the deposit. A deposit can be applied to an investment,
 * taken back off it (an admin's unmatch, a bank reversal) and applied again, so each application gets
 * its own key and a reversal names the posting it reverses:
 *
 *   applied to an investment   deposit_received:{investment}:{deposit}        first application
 *                              deposit_received:{investment}:{deposit}:{n}    the n-th re-application
 *   taken back off again       deposit_reversed:{id of the deposit_received transaction reversed}
 *
 * Rows written before this scheme keep their keys: an investment's first deposit used
 * `deposit_received:{investment}` (no deposit id — see findLiveDepositReceived's fallback) and a
 * top-up used the first form above. A posting the ledger already holds under a key is never written
 * twice (the ledger returns the existing one), which is why a second application MUST get a new key —
 * a repeated key would be silently skipped while the investment moved on.
 */
export const LEGACY_FIRST_DEPOSIT_KEY = (investmentId: string) => `deposit_received:${investmentId}`;
export const DEPOSIT_REVERSAL_KEY = (depositReceivedTransactionId: string) => `deposit_reversed:${depositReceivedTransactionId}`;

function base(investmentId: string, paymentTransactionId: string): string {
  return `deposit_received:${investmentId}:${paymentTransactionId}`;
}

/** The key for applying this deposit to this investment right now: the plain form the first time,
 * suffixed with how many times it has been applied before. Call it under the investment's lock. */
export async function nextDepositReceivedKey(tx: Db, investmentId: string, paymentTransactionId: string): Promise<string> {
  const prefix = base(investmentId, paymentTransactionId);
  const earlier = await tx.ledgerTransaction.count({
    where: { type: "deposit_received", sourceType: "investment", sourceId: investmentId, idempotencyKey: { startsWith: prefix } },
  });
  return earlier === 0 ? prefix : `${prefix}:${earlier}`;
}

export interface LiveDepositReceived {
  ledgerTransactionId: string;
  amount: Prisma.Decimal;
}

async function isReversed(tx: Db, ledgerTransactionId: string): Promise<boolean> {
  return (await tx.ledgerTransaction.count({ where: { idempotencyKey: DEPOSIT_REVERSAL_KEY(ledgerTransactionId) } })) > 0;
}

async function pendingDepositDebit(tx: Db, ledgerTransactionId: string): Promise<Prisma.Decimal> {
  const posting = await tx.ledgerPosting.findFirstOrThrow({
    where: { transactionId: ledgerTransactionId, direction: "debit", account: { accountType: "pending_deposit" } },
  });
  return posting.amount;
}

/**
 * The "funds received" posting that currently stands for this deposit on this investment — the latest
 * application not yet reversed — or null if the deposit is not applied to it. The amount is the
 * posting's own, so a reversal mirrors exactly what was posted.
 *
 * Fallback for the key an investment's first deposit used before this scheme (no deposit id in it): it
 * stands for this deposit only if it has not been reversed, this deposit has no keyed posting at all,
 * and this deposit is the earliest one applied to the investment — the one the first-deposit path
 * could only ever have been called for.
 */
export async function findLiveDepositReceived(tx: Db, investmentId: string, paymentTransactionId: string): Promise<LiveDepositReceived | null> {
  const candidates = await tx.ledgerTransaction.findMany({
    where: { type: "deposit_received", sourceType: "investment", sourceId: investmentId, idempotencyKey: { startsWith: base(investmentId, paymentTransactionId) } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  for (const candidate of candidates) {
    if (!(await isReversed(tx, candidate.id))) {
      return { ledgerTransactionId: candidate.id, amount: await pendingDepositDebit(tx, candidate.id) };
    }
  }
  if (candidates.length > 0) return null;

  const legacy = await tx.ledgerTransaction.findUnique({ where: { idempotencyKey: LEGACY_FIRST_DEPOSIT_KEY(investmentId) }, select: { id: true } });
  if (!legacy || (await isReversed(tx, legacy.id))) return null;
  // Written by the whole-investment reversal this scheme replaced.
  if ((await tx.ledgerTransaction.count({ where: { idempotencyKey: `deposit_reversed:${investmentId}` } })) > 0) return null;
  const earliest = await tx.paymentTransaction.findFirst({
    where: { direction: "inbound", settlesType: "investment", settlesId: investmentId },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (earliest?.id !== paymentTransactionId) return null;
  return { ledgerTransactionId: legacy.id, amount: await pendingDepositDebit(tx, legacy.id) };
}
