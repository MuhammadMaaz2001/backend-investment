import type { Prisma } from "../../src/generated/prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * Part of scripts/cleanup-test-accounts.ts (local dev database only; the script's own guard refuses anything else).
 *
 * Money recorded by hand (payments/manualPaid.ts, manualPayIn.ts) is money history: a payment row carries who recorded it and a confirmed record
 * is final (a trigger refuses to delete it). Nothing here deletes any of it. An account is refused when it recorded any (an administrator), or
 * when a payment recorded by hand belongs to it (an investor: a payout line, withdrawal or refund of theirs paid by hand, or a deposit
 * recorded against one of their investments). The same rule is in the permanent delete (deletion/kinds/account.ts), which can never reach such an
 * account anyway: money recorded for an investor or agent always leaves ledger accounts or refund, withdrawal or commission rows that block it.
 */

export async function manualRecordsFor(tx: Tx, who: { userId: string; investorId: string | null }) {
  const found = {
    manualRecordsRaised: await tx.manualPaymentRecord.count({ where: { createdBy: who.userId } }),
    manualPaymentsRecorded: await tx.paymentTransaction.count({ where: { manualRecordedBy: who.userId } }),
    manualPaymentsForInvestor: 0,
  };
  if (who.investorId) {
    const investments = (await tx.investment.findMany({ where: { investorId: who.investorId }, select: { id: true } })).map((i) => i.id);
    const [payouts, withdrawals, refunds] = await Promise.all([
      tx.payout.findMany({ where: { investmentId: { in: investments } }, select: { id: true } }),
      tx.withdrawal.findMany({ where: { investorId: who.investorId }, select: { id: true } }),
      tx.refund.findMany({ where: { investorId: who.investorId }, select: { id: true } }),
    ]);
    const items = await tx.manualPaymentRecordItem.count({
      where: {
        OR: [
          { kind: "payout", itemId: { in: payouts.map((p) => p.id) } },
          { kind: "withdrawal", itemId: { in: withdrawals.map((w) => w.id) } },
          { kind: "refund", itemId: { in: refunds.map((r) => r.id) } },
        ],
      },
    });
    const deposits = await tx.paymentTransaction.count({ where: { channel: "manual", direction: "inbound", settlesId: { in: investments } } });
    found.manualPaymentsForInvestor = items + deposits;
  }
  return found;
}

/** Why an account tied to money recorded by hand is refused, naming each kind found; null when there is none. */
export function manualRecordsRefusal(email: string, found: Awaited<ReturnType<typeof manualRecordsFor>>): string | null {
  const blocking = Object.entries(found).filter(([, n]) => n > 0);
  if (blocking.length === 0) return null;
  return `${email} is tied to money recorded by hand (${blocking.map(([k, n]) => `${k}: ${n}`).join(", ")}): it is money history and is never deleted, so nothing was deleted.`;
}
