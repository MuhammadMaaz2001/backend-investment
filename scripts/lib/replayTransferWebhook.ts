import { createHmac, randomUUID } from "node:crypto";
import { assertTransferSimulationAllowed } from "./simulateTransfer";

/**
 * The testable core of scripts/dev-replay-transfer-webhook.ts: builds the `payout.transfer.*` delivery Airwallex would send for a transfer we made,
 * correctly signed with the webhook secret, to be posted to THIS backend's own webhook route. It exists because the sandbox only reaches a local
 * backend through a tunnel; with the tunnel down a sent withdrawal, payout or refund waits for ever. The backend's real handler does the rest (signature
 * check, event record, settlement), exactly as in production.
 */

/** Refuses unless NODE_ENV is exactly "development", the database is the local dev one and the Airwallex host is a sandbox. */
export function assertReplayAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string; AIRWALLEX_BASE_URL?: string }): void {
  if ((env.NODE_ENV ?? "") !== "development") {
    throw new Error(`[replay-transfer-webhook] Refusing to run unless NODE_ENV is exactly "development" (it is "${env.NODE_ENV ?? ""}"). Replaying a bank notice is for local development only.`);
  }
  assertTransferSimulationAllowed(env);
}

export type ReplayedEvent = "payout.transfer.paid" | "payout.transfer.failed" | "payout.transfer.cancelled";

export const REPLAY_STATUS_TO_EVENT: Record<string, ReplayedEvent> = { paid: "payout.transfer.paid", failed: "payout.transfer.failed", cancelled: "payout.transfer.cancelled" };

export interface ReplayedTransfer {
  airwallexRef: string;
  requestId: string;
  amount: string;
  currency: string;
}

export function signDelivery(body: string, secret: string, timestamp: string): string {
  return createHmac("sha256", secret).update(timestamp).update(Buffer.from(body, "utf8")).digest("hex");
}

/** The body and headers of one delivery. The amount and currency are the transfer's own, so the handler's cross-check passes. */
export function buildTransferDelivery(transfer: ReplayedTransfer, name: ReplayedEvent, secret: string, options: { failureReason?: string; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const event = {
    id: `evt_dev_replay_${randomUUID()}`,
    name,
    account_id: "acct_dev_replay",
    data: {
      id: transfer.airwallexRef,
      request_id: transfer.requestId,
      status: name.endsWith("paid") ? "PAID" : name.endsWith("failed") ? "FAILED" : "CANCELLED",
      transfer_amount: transfer.amount,
      transfer_currency: transfer.currency,
      ...(options.failureReason ? { failure_reason: options.failureReason } : {}),
    },
    created_at: now.toISOString(),
    version: "2026-08-21",
  };
  const body = JSON.stringify(event);
  const timestamp = String(now.getTime());
  return { body, headers: { "Content-Type": "application/json", "x-timestamp": timestamp, "x-signature": signDelivery(body, secret, timestamp) } };
}
