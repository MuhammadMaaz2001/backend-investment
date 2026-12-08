import type { InvestingAccount, PayoutHoldReason, Prisma } from "../generated/prisma/client";
import { COMPLIANCE_ROLES, PAYMENTS_ADMIN_ROLES } from "../config/constants";
import { evaluateAccountReadiness } from "../investors/bank/account";
import { accountBlock, accountForInvestment, destinationFingerprint, type DestinationFingerprint } from "../payments/destinationCheck";
import { accountValidationRequired, type Rail } from "../payments/channel";

/**
 * Whether a payout line may be sent, decided from the records as they are now. One function, used when a batch is
 * built, when it is raised, when it is approved and again just before the transfer is created, so the four can
 * never disagree. A line is HELD, never sent, for the first reason found, in this order:
 *   investment_not_payable  the investment is not active or matured
 *   compliance              the investor's account is not active, or their KYC is not approved (derived from those
 *                           two fields; there is no separate compliance flag)
 *   no_bank_account / bank_details_incomplete / bank_details_refused / bank_not_validated
 *                           the account its payouts follow is missing, incomplete, refused, or not yet accepted by Airwallex
 *   amount_over_cap         the line's total is more than the sum of its distributions' caps (cannot happen unless
 *                           something is wrong: a sanity net)
 * Reasons set by a person (admin_hold, compliance_hold) or by an event (returned_by_bank) are never evaluated here: they
 * stay until someone allowed to releases them (releaseRolesFor).
 */

/** Reasons the system works out for itself and clears for itself once they no longer apply (at the next build). */
export const AUTO_CLEARING_HOLD_REASONS: readonly PayoutHoldReason[] = [
  "no_bank_account",
  "bank_details_incomplete",
  "bank_not_validated",
  "bank_details_refused",
  "bank_details_changed",
  "compliance",
  "investment_not_payable",
  "amount_over_cap",
];

/** The investor-actionable reasons: the investor is emailed when a line is first held for one of these. Never
 * a compliance hold or an admin's hold (nothing there for the investor to do, and it must not tip anyone off). */
export const INVESTOR_NOTIFIED_HOLD_REASONS: readonly PayoutHoldReason[] = ["no_bank_account", "bank_details_incomplete", "bank_not_validated", "bank_details_refused"];

export interface HoldVerdict {
  reason: PayoutHoldReason | null;
  /** What the destination looks like now; null when there is no account at all. */
  destination: DestinationFingerprint | null;
  account: InvestingAccount | null;
}

export async function evaluateLineHold(
  tx: Prisma.TransactionClient,
  input: { investmentId: string; grossAmount: Prisma.Decimal; capTotal: Prisma.Decimal | null },
  /** The payment's own rail when it has one (the sender passes "airwallex", a manual record "manual"); otherwise the default decides. */
  opts: { rail?: Rail } = {},
): Promise<HoldVerdict> {
  const investment = await tx.investment.findUniqueOrThrow({
    where: { id: input.investmentId },
    include: { investor: { include: { user: { select: { status: true } } } } },
  });
  const account = await accountForInvestment(tx, investment);
  const destination = account ? destinationFingerprint(account) : null;
  const verdict = (reason: PayoutHoldReason | null): HoldVerdict => ({ reason, destination, account });

  if (investment.status !== "active" && investment.status !== "matured") return verdict("investment_not_payable");
  if (investment.investor.user.status !== "active" || investment.investor.kycStatus !== "approved") return verdict("compliance");
  if (!account) return verdict("no_bank_account");
  const block = accountBlock(account, evaluateAccountReadiness(account), { requireValidated: await accountValidationRequired(tx, opts.rail) });
  if (block) {
    return verdict(block.kind === "incomplete" ? "bank_details_incomplete" : block.kind === "refused" ? "bank_details_refused" : "bank_not_validated");
  }
  if (input.capTotal && input.grossAmount.gt(input.capTotal)) return verdict("amount_over_cap");
  return verdict(null);
}

/**
 * Who may release a hold a person must lift. A compliance admin's hold is lifted only by the compliance roles (compliance admin, admin, super
 * admin) - a finance admin must not be able to undo it. An admin's hold, and a payout the bank sent back, are lifted by the payments roles (and
 * the super admin); the returned one also needs the investor's bank details to pass a fresh check (payouts/lines.ts). Holds the
 * system works out for itself clear themselves and have no releasers.
 */
export function releaseRolesFor(reason: PayoutHoldReason | null): string[] {
  switch (reason) {
    case "compliance_hold":
      return [...COMPLIANCE_ROLES];
    case "admin_hold":
    case "returned_by_bank":
      return [...PAYMENTS_ADMIN_ROLES];
    default:
      return [];
  }
}

/** Plain words for a person about why a line is held. */
export function holdReasonText(reason: PayoutHoldReason): string {
  switch (reason) {
    case "no_bank_account":
      return "The investor has no payout bank account linked to this investment.";
    case "bank_details_incomplete":
      return "The investor's payout bank details are missing something a transfer needs.";
    case "bank_not_validated":
      return "The investor's payout bank details have not been accepted by the bank network yet.";
    case "bank_details_refused":
      return "The bank network refused the investor's payout bank details.";
    case "bank_details_changed":
      return "The investor's bank details changed after this payout was approved. It needs to be approved again with the new details.";
    case "returned_by_bank":
      return "The bank returned this payout after reporting it delivered. It stays held until someone releases it.";
    case "compliance":
      return "The investor's account is not active, or their identity checks are not approved.";
    case "admin_hold":
      return "Held by an administrator.";
    case "compliance_hold":
      return "Held by a compliance administrator. Only a compliance administrator, an administrator or the super administrator can release it.";
    case "investment_not_payable":
      return "The investment is no longer active, so nothing is paid on it.";
    case "amount_over_cap":
      return "The amount is more than the investment's agreed return allows, so it was held for checking.";
  }
}
