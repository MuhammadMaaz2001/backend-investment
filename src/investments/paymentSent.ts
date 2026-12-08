import { prisma } from "../lib/prisma";
import { ConflictError } from "../errors/AppError";
import { resolveOwnInvestorProfile } from "../investors/service";
import { notifyMany, enqueueDispatch } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { findOwnInvestmentOrThrow, shapeInvestment } from "./service";

// ==========================================================
// "I've sent my payment" — the investor telling us a transfer is on its way. INFORMATION, not a
// decision: this writes one timestamp and queues an email, and nothing else. It never touches
// the ledger, never changes the investment's status, never sets amountReceived, and is never
// read by activation or reconciliation. Funds are confirmed only by the Airwallex webhook or an
// admin's manual match (payments/service.ts) — the investor's word can't substitute for either.
//
// Design decisions:
// - Only while the investor is waiting for money to arrive: status=pending_funding with the
//   instructions actually shown (bank details recorded), or funding_shortfall (asked to send the
//   difference). Before that there is nothing to have followed; once the funds are in and no
//   more is owed, the statement is moot.
// - In funding_shortfall the declaration is recorded in topUpSentAt, NOT paymentSentAt. The
//   shortfall investor already made an original declaration before the short deposit landed;
//   keeping the two apart preserves that history and makes "I've sent the difference" genuinely
//   new information. It notifies admins again (once) — unlike a repeat click, a top-up is news
//   they can't infer from the first email, and the shortfall is the longest wait of all. Repeat
//   clicks in that status are idempotent exactly like the first case.
// - Declaring twice (in the same stage) is a harmless repeat: the original time is kept, nothing
//   is re-sent. The guard is the WHERE clause of the write itself (the stage's column IS NULL AND
//   the status still matches), so two simultaneous clicks can't both "win" and notify twice — the same
//   idiom as ensurePendingFunding.
// - No undo. Admins are emailed at the moment of the first declaration; silently retracting it
//   afterwards would leave them expecting money on the strength of an email whose premise has
//   quietly vanished. The column is a timestamped statement, not a toggle. (A wrongly-declared
//   payment costs an admin a look at an investment that isn't funded yet — no money is at risk.)
// ==========================================================

type DeclarationColumn = "paymentSentAt" | "topUpSentAt";

export async function declarePaymentSent(userId: string, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const existing = await findOwnInvestmentOrThrow(investor.id, investmentId);

  // Already declared for the stage the investment is in: repeat clicks (and a retry after a
  // dropped response) succeed and change nothing. Checked before the status rule so an investor
  // who declared, and whose funds have since arrived, still gets a calm answer, not an error.
  if (existing.reinvestedFromInvestmentId) throw new ConflictError("This investment is funded from your matured investment, so there is no payment for you to make.");
  if (alreadyDeclared(existing)) return { investment: shapeInvestment(existing) };

  assertCanDeclare(existing);
  const column: DeclarationColumn = existing.status === "funding_shortfall" ? "topUpSentAt" : "paymentSentAt";

  const now = new Date();
  const { won, notificationIds } = await prisma.$transaction(async (tx) => {
    const updated = await tx.investment.updateMany({
      where: { id: existing.id, [column]: null, status: existing.status },
      data: { [column]: now },
    });
    if (updated.count === 0) return { won: false, notificationIds: [] as string[] };

    const recipients = await getPaymentsAdminRecipientUserIds(tx);
    const { notificationIds } = await notifyMany(tx, {
      type: "investment.payment_declared",
      userIds: recipients,
      payload: { investmentId: existing.id },
    });
    return { won: true, notificationIds };
  });

  if (won) await enqueueDispatch(notificationIds);

  // Re-read either way: on a lost race the row now tells us whether someone else declared
  // (fine — same answer as a repeat) or the investment moved on (a real conflict).
  const fresh = await findOwnInvestmentOrThrow(investor.id, investmentId);
  if (!won && !alreadyDeclared(fresh)) assertCanDeclare(fresh);
  return { investment: shapeInvestment(fresh) };
}

function alreadyDeclared(i: { status: string; paymentSentAt: Date | null; topUpSentAt: Date | null }): boolean {
  if (i.status === "pending_funding") return i.paymentSentAt !== null;
  if (i.status === "funding_shortfall") return i.topUpSentAt !== null;
  // Any other status: nothing more can be declared, so an earlier declaration of either kind
  // means "already on record" rather than an error.
  return i.paymentSentAt !== null || i.topUpSentAt !== null;
}

function assertCanDeclare(investment: { status: string; fundingBankDetails: unknown }): void {
  switch (investment.status) {
    case "pending_funding":
      if (!investment.fundingBankDetails) {
        throw new ConflictError("Payment instructions haven't been shown for this investment yet, so there is no payment to confirm");
      }
      return;
    case "funding_shortfall":
      return;
    case "draft":
    case "docs_signed":
      throw new ConflictError("This investment hasn't reached the payment step yet — you can confirm you've sent your payment once you have your payment instructions");
    case "funding_reversed":
    case "withdrawn":
    case "cancelled":
      throw new ConflictError("This investment is no longer waiting for a payment");
    default:
      // funding_received, pending_approval, active, matured — the funds are in and nothing
      // more is owed, so there is nothing left to declare.
      throw new ConflictError("We have already received a payment for this investment, so there is nothing more to confirm");
  }
}
