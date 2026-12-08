import { createHmac } from "node:crypto";
import request from "supertest";
import type { Express } from "express";

/**
 * Builds real Airwallex webhook payload shapes — copied field-for-field from a real sandbox
 * capture (see CLAUDE.md's payments-webhook entry: a temporary echo server + ngrok, before any
 * production code was written), not guessed from documentation. Both events share `depositId`
 * and `reference` — the whole basis for "key idempotency on the deposit id, not the outer event
 * id" (deposit.settled's own id IS `${depositId}_deposit.settled`; balance.ga.top_up's id is an
 * unrelated opaque string, confirmed live).
 */

export interface DepositFixture {
  depositId: string;
  amount: number;
  currency?: string;
  fee?: number;
  reference?: string | null;
  payerName?: string;
}

export function buildDepositSettledEvent(f: DepositFixture) {
  return {
    id: `${f.depositId}_deposit.settled`,
    name: "deposit.settled",
    account_id: "acct_test",
    data: {
      amount: f.amount,
      created_at: Date.now(),
      currency: f.currency ?? "USD",
      fee: { amount: f.fee ?? 0, currency: f.currency ?? "USD" },
      global_account_id: "ga_test",
      id: f.depositId,
      ...(f.reference !== undefined ? { reference: f.reference } : { reference: "test" }),
      payer: { name: f.payerName ?? "Test Payer" },
      provider_transaction_id: `provider_${f.depositId}`,
      settled_at: Date.now(),
      status: "SETTLED",
      type: "BANK_TRANSFER",
    },
    created_at: new Date().toISOString(),
    version: "2026-08-21",
  };
}

/**
 * deposit.reversed — UNLIKE buildDepositSettledEvent/buildBalanceTopUpEvent above, this shape is
 * NOT confirmed against a real sandbox capture (see CLAUDE.md's deposit-reversal entry). It
 * assumes the same `data.id` convention as deposit.settled, since it's presumably the same
 * underlying deposit-lifecycle event family — flagged here rather than silently treated as
 * verified.
 */
export function buildDepositReversedEvent(f: DepositFixture) {
  return {
    id: `${f.depositId}_deposit.reversed`,
    name: "deposit.reversed",
    account_id: "acct_test",
    data: {
      amount: f.amount,
      currency: f.currency ?? "USD",
      global_account_id: "ga_test",
      id: f.depositId,
      ...(f.reference !== undefined ? { reference: f.reference } : { reference: "test" }),
      payer: { name: f.payerName ?? "Test Payer" },
      reversed_at: new Date().toISOString(),
      status: "REVERSED",
      type: "BANK_TRANSFER",
    },
    created_at: new Date().toISOString(),
    version: "2026-08-21",
  };
}

export function buildBalanceTopUpEvent(f: DepositFixture) {
  return {
    id: `evt_${f.depositId}_top_up`,
    name: "balance.ga.top_up",
    account_id: "acct_test",
    data: {
      ccy: f.currency ?? "USD",
      amount: f.amount,
      balance: 1000000,
      type: "DEPOSIT",
      transaction_reference: {
        deposit_id: f.depositId,
        global_account_id: "ga_test",
        transaction_id: f.depositId,
        payer_name: f.payerName ?? "Test Payer",
        payer_bank_name: "Example Bank",
      },
      ...(f.reference !== undefined ? { reference: f.reference } : { reference: "test" }),
      created_at: new Date().toISOString(),
    },
    created_at: new Date().toISOString(),
    version: "2026-08-21",
  };
}

/**
 * payout.transfer.paid / .failed / .cancelled - the settlement of a transfer the company sent. NOT
 * confirmed against a real sandbox capture (no delivery of these was captured); it assumes the
 * event's `data` is the transfer object itself (`data.id` the transfer id, `data.request_id` the
 * key it was created with), as Airwallex documents for the transfer webhooks. Flagged in CLAUDE.md.
 */
export function buildTransferEvent(name: "payout.transfer.paid" | "payout.transfer.failed" | "payout.transfer.cancelled", f: { transferId: string; requestId: string; failureReason?: string }) {
  return {
    id: `evt_${f.transferId}_${name}`,
    name,
    account_id: "acct_test",
    data: {
      id: f.transferId,
      request_id: f.requestId,
      status: name.endsWith("paid") ? "PAID" : name.endsWith("failed") ? "FAILED" : "CANCELLED",
      transfer_currency: "USD",
      ...(f.failureReason ? { failure_reason: f.failureReason } : {}),
    },
    created_at: new Date().toISOString(),
    version: "2026-08-21",
  };
}

export function signWebhookBody(bodyString: string, secret: string, timestamp: string = String(Date.now())) {
  const signature = createHmac("sha256", secret).update(timestamp).update(Buffer.from(bodyString, "utf8")).digest("hex");
  return { signature, timestamp };
}

/** Sends a real, correctly-signed webhook delivery through the actual HTTP route. */
export function postSignedWebhook(app: Express, event: unknown, options: { secret: string; timestamp?: string; signature?: string; bodyOverride?: string }) {
  const bodyString = options.bodyOverride ?? JSON.stringify(event);
  const timestamp = options.timestamp ?? String(Date.now());
  const signature = options.signature ?? signWebhookBody(bodyString, options.secret, timestamp).signature;

  return request(app)
    .post("/aw-webhook")
    .set("Content-Type", "application/json")
    .set("x-timestamp", timestamp)
    .set("x-signature", signature)
    .send(bodyString);
}
