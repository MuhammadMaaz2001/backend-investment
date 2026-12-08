import { randomUUID } from "node:crypto";
import { assertReplayAllowed, signDelivery } from "./replayTransferWebhook";

/**
 * The testable core of scripts/dev-replay-deposit-webhook.ts: builds the deposit notices Airwallex would send for an incoming bank deposit,
 * correctly signed with the webhook secret, to be posted to THIS backend's own webhook route. It exists because the sandbox only reaches a local
 * backend through a tunnel (ngrok); with the tunnel down a simulated deposit never arrives. The backend's real handler does the rest (signature
 * check, event record, matching, funds-received posting, activation approval), exactly as in production. Nothing is written by the script itself,
 * and it never calls Airwallex.
 *
 * The two notices Airwallex really sends for one deposit (payments/service.ts's normalizeDepositEvent) are built here: `deposit.settled` (carries
 * the fee) and `balance.ga.top_up` (carries the payer's bank). Both name the SAME deposit id, so sending both - or the same deposit twice - is
 * the redelivery the handler is built to take: the deposit is applied once.
 */

export { assertReplayAllowed };

export type DepositNotice = "settled" | "top_up";
export const DEPOSIT_NOTICE_CHOICES = ["settled", "top_up", "both"] as const;
export type DepositNoticeChoice = (typeof DEPOSIT_NOTICE_CHOICES)[number];

export interface ReplayedDeposit {
  depositId: string;
  reference: string;
  amount: string;
  currency: string;
  payerName: string | null;
  payerBankName: string | null;
  /** The fee Airwallex reports on the deposit (carried by `deposit.settled` only); omitted when none. */
  fee: string | null;
}

export function noticesFor(choice: DepositNoticeChoice): DepositNotice[] {
  return choice === "both" ? ["settled", "top_up"] : [choice];
}

/** The body and headers of one delivery, shaped as the live notices were captured (see payments/service.ts). */
export function buildDepositDelivery(deposit: ReplayedDeposit, notice: DepositNotice, secret: string, options: { now?: Date } = {}) {
  const now = options.now ?? new Date();
  const event =
    notice === "settled"
      ? {
          id: `${deposit.depositId}_deposit.settled`,
          name: "deposit.settled",
          account_id: "acct_dev_replay",
          data: {
            id: deposit.depositId,
            amount: deposit.amount,
            currency: deposit.currency,
            ...(deposit.fee ? { fee: { amount: deposit.fee, currency: deposit.currency } } : {}),
            ...(deposit.payerName ? { payer: { name: deposit.payerName } } : {}),
            reference: deposit.reference,
            status: "SETTLED",
            global_account_id: "ga_dev_replay",
          },
          created_at: now.toISOString(),
          version: "2026-08-21",
        }
      : {
          id: randomUUID(),
          name: "balance.ga.top_up",
          account_id: "acct_dev_replay",
          data: {
            amount: deposit.amount,
            ccy: deposit.currency,
            reference: deposit.reference,
            transaction_reference: {
              deposit_id: deposit.depositId,
              global_account_id: "ga_dev_replay",
              ...(deposit.payerName ? { payer_name: deposit.payerName } : {}),
              ...(deposit.payerBankName ? { payer_bank_name: deposit.payerBankName } : {}),
            },
          },
          created_at: now.toISOString(),
          version: "2026-08-21",
        };
  const body = JSON.stringify(event);
  const timestamp = String(now.getTime());
  return { body, headers: { "Content-Type": "application/json", "x-timestamp": timestamp, "x-signature": signDelivery(body, secret, timestamp) } };
}

/** A deposit id no real one can be mistaken for; passing the same one again replays the same deposit. */
export const newReplayDepositId = () => `dev_replay_dep_${randomUUID()}`;
