import type { InvestingAccount, Prisma, WithdrawalHoldReason } from "../generated/prisma/client";
import { evaluateAccountReadiness } from "../investors/bank/account";
import { accountBlock, accountForInvestment, destinationFingerprint, destinationMatches } from "../payments/destinationCheck";
import { accountValidationRequired, type Rail } from "../payments/channel";

/**
 * Whether a withdrawal may be sent, decided from the records as they are now - used when it is raised, when it is approved and again
 * just before the transfer is created, so the three cannot disagree. Held, never sent, for the first reason found:
 *   compliance              the investor's account is not active, or their KYC is not approved (derived; there is no separate flag)
 *   no_bank_account / bank_details_incomplete / bank_details_refused / bank_not_validated
 *                           the account its payouts follow is missing, incomplete, refused, or not yet accepted by Airwallex
 *   bank_details_changed    the account's details are not those the approver was shown (needs a new withdrawal, so a new approval)
 * `admin_hold` (placed by a person) and `returned_by_bank` (the bank sent a paid one back) are never evaluated here: they stay until
 * a person releases them.
 */

/** What is kept of the destination an approver was shown: the account, when it last changed, the keyed fingerprint and the last characters. Nothing else (the table refuses any other key). */
export interface StoredDestination {
  accountId: string;
  detailsChangedAt: string | null;
  hash: string;
  accountReference: string | null;
}

export function storedDestinationOf(account: InvestingAccount): StoredDestination {
  const fp = destinationFingerprint(account);
  return { accountId: fp.accountId, detailsChangedAt: fp.detailsChangedAt, hash: fp.hash, accountReference: fp.accountReference };
}

/**
 * A withdrawal an administrator held while it was still waiting for its approval. Nothing has been set aside for it (the earmark is made
 * by the approval), so it has no queued transfer and releasing it only returns it to the approval. Every other held withdrawal was approved.
 */
export function isHeldBeforeApproval(w: { status: string; earmarkLedgerTransactionId: string | null }): boolean {
  return w.status === "held" && w.earmarkLedgerTransactionId === null;
}

export interface WithdrawalHoldVerdict {
  reason: WithdrawalHoldReason | null;
  account: InvestingAccount | null;
  live: StoredDestination | null;
}

export async function evaluateWithdrawalHold(
  tx: Prisma.TransactionClient,
  input: { investmentId: string; approved: StoredDestination | null },
  /** The payment's own rail when it has one (the sender passes "airwallex", a manual record "manual"); otherwise the default decides. */
  opts: { rail?: Rail } = {},
): Promise<WithdrawalHoldVerdict> {
  const investment = await tx.investment.findUniqueOrThrow({ where: { id: input.investmentId }, include: { investor: { include: { user: { select: { status: true } } } } } });
  const account = await accountForInvestment(tx, investment);
  const live = account ? storedDestinationOf(account) : null;
  const verdict = (reason: WithdrawalHoldReason | null): WithdrawalHoldVerdict => ({ reason, account, live });

  if (investment.investor.user.status !== "active" || investment.investor.kycStatus !== "approved") return verdict("compliance");
  if (!account) return verdict("no_bank_account");
  const block = accountBlock(account, evaluateAccountReadiness(account), { requireValidated: await accountValidationRequired(tx, opts.rail) });
  if (block) return verdict(block.kind === "incomplete" ? "bank_details_incomplete" : block.kind === "refused" ? "bank_details_refused" : "bank_not_validated");
  if (input.approved && (input.approved.accountId !== account.id || !destinationMatches(input.approved.hash, account) || input.approved.detailsChangedAt !== live!.detailsChangedAt)) {
    return verdict("bank_details_changed");
  }
  return verdict(null);
}

/** Reasons the investor can do something about: they are told (in the app) when a withdrawal is first held for one. Never a compliance reason or an admin's hold. */
export const INVESTOR_NOTIFIED_WITHDRAWAL_HOLDS: readonly WithdrawalHoldReason[] = ["no_bank_account", "bank_details_incomplete", "bank_not_validated", "bank_details_refused"];

export function withdrawalHoldText(reason: WithdrawalHoldReason): string {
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
      return "The investor's bank details changed after this withdrawal was approved. Cancel it and raise a new one so the approver sees the new details.";
    case "returned_by_bank":
      return "The bank returned this withdrawal after reporting it delivered. It stays held until someone releases it.";
    case "compliance":
      return "The investor's account is not active, or their identity checks are not approved.";
    case "admin_hold":
      return "Held by an administrator.";
  }
}
