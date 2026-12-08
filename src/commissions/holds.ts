import type { AgentBankAccount, CommissionHoldReason, Prisma } from "../generated/prisma/client";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import { evaluateAccountReadiness } from "../investors/bank/account";
import { destinationFingerprint, type DestinationFingerprint } from "../payments/destinationCheck";
import { getCommissionSettings } from "./settings";
import { accountValidationRequired, type Rail } from "../payments/channel";

/**
 * Whether an agent's commission payment may be sent, decided from the records as they are now. One function, used when a batch is built,
 * when it is raised, when it is approved and again just before the transfer is created, so the four can never disagree. The first reason
 * found, in this order, holds the payment (nothing is posted, nothing is sent):
 *   agent_not_active         the agent's account is deactivated (commission keeps accruing; payment waits for them to be active again)
 *   agent_lapsed             the agent is lapsed and the setting says payment waits while they are (earned commission is never forfeited)
 *   no_bank_account          the agent has not entered a payout account
 *   bank_details_not_valid   the details are incomplete, refused by the bank network, or not accepted yet
 * Reasons a person sets (admin_hold) or an event sets (returned_by_bank) are never evaluated here: they stay until someone releases them.
 * `bank_details_changed` is not found here either: it is the difference between the account the approver was shown and the one now.
 */

/** Reasons the system works out for itself and clears for itself once they no longer apply (at the next build). */
export const AUTO_CLEARING_HOLD_REASONS: readonly CommissionHoldReason[] = ["agent_not_active", "agent_lapsed", "no_bank_account", "bank_details_not_valid", "bank_details_changed"];

/** The reasons the agent can put right themselves: they are told in the app when a payment is first held for one. */
export const AGENT_NOTIFIED_HOLD_REASONS: readonly CommissionHoldReason[] = ["no_bank_account", "bank_details_not_valid", "bank_details_changed"];

export const needsManualRelease = (reason: CommissionHoldReason | null): boolean => reason === "admin_hold" || reason === "returned_by_bank";

/** Who may release a hold a person must lift: the payments roles and the super admin. */
export const RELEASE_ROLES: string[] = [...PAYMENTS_ADMIN_ROLES];

export interface PaymentHoldVerdict {
  reason: CommissionHoldReason | null;
  destination: DestinationFingerprint | null;
  account: AgentBankAccount | null;
}

export const COMMISSION_DESTINATION_PURPOSE = "commission-destination";

export async function evaluatePaymentHold(tx: Prisma.TransactionClient, agentId: string, opts: { rail?: Rail } = {}): Promise<PaymentHoldVerdict> {
  const agent = await tx.agentProfile.findUniqueOrThrow({ where: { id: agentId }, include: { user: { select: { status: true } }, bankAccount: true } });
  const account = agent.bankAccount;
  const destination = account ? destinationFingerprint(account, COMMISSION_DESTINATION_PURPOSE) : null;
  const verdict = (reason: CommissionHoldReason | null): PaymentHoldVerdict => ({ reason, destination, account });

  if (agent.user.status !== "active") return verdict("agent_not_active");
  if (agent.lapsedAt !== null && (await getCommissionSettings(tx)).holdPaymentWhileLapsed) return verdict("agent_lapsed");
  if (!account) return verdict("no_bank_account");
  const readiness = evaluateAccountReadiness(account);
  // A payment paid by hand, or a deployment with no Airwallex, needs a complete account and nothing more (a refusal Airwallex recorded still blocks).
  const requireValidated = await accountValidationRequired(tx, opts.rail);
  if (!readiness.complete || readiness.validationStatus === "refused" || (requireValidated && readiness.validationStatus !== "validated")) return verdict("bank_details_not_valid");
  return verdict(null);
}

/** Plain words for a person about why a payment is held. */
export function holdReasonText(reason: CommissionHoldReason): string {
  switch (reason) {
    case "agent_not_active":
      return "The agent's account is deactivated, so nothing is paid to them until it is active again.";
    case "agent_lapsed":
      return "The agent is lapsed, so payment of the commission they have earned waits until an administrator reinstates them.";
    case "no_bank_account":
      return "The agent has not entered a bank account for their commission yet.";
    case "bank_details_not_valid":
      return "The agent's bank details are missing something a transfer needs, or the bank network has not accepted them.";
    case "bank_details_changed":
      return "The agent's bank details changed after this payment was approved. It needs to be approved again with the new details.";
    case "admin_hold":
      return "Held by an administrator.";
    case "returned_by_bank":
      return "The bank returned this payment after reporting it delivered. It stays held until someone releases it.";
  }
}
