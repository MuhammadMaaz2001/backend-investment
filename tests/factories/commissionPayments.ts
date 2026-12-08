import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { runOutboundSweepOnce } from "../../src/payments/outbound";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import type { TestAdmin } from "./refunds";

/** What the outbound sender does on each tick. */
export const sendQueued = () => runOutboundSweepOnce();

export const paymentsOf = (agentId: string) => prisma.commissionPayment.findMany({ where: { agentId, status: { not: "cancelled" } }, orderBy: { createdAt: "asc" } });

export async function transferOf(paymentId: string) {
  const payment = await prisma.commissionPayment.findUniqueOrThrow({ where: { id: paymentId } });
  const tx = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: payment.paymentTransactionId! } });
  const transfer = fakeAirwallex.transfers.find((t) => t.requestId === tx.requestId || t.id === tx.airwallexRef);
  return { payment, tx, transfer };
}

/** Delivers a signed settlement notice for the transfer a commission payment made. */
export async function commissionSettlement(paymentId: string, name: "payout.transfer.paid" | "payout.transfer.failed" | "payout.transfer.cancelled", failureReason?: string) {
  const { transfer } = await transferOf(paymentId);
  if (!transfer) throw new Error("no transfer was created for this commission payment");
  return postSignedWebhook(app, buildTransferEvent(name, { transferId: transfer.id, requestId: transfer.requestId!, failureReason }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
}

export const paymentAdminApi = {
  hold: (admin: TestAdmin, id: string, note = "Waiting for the agent to confirm their details", agentReason = "documents_needed") =>
    request(app).post(`/admin/commissions/payments/${id}/hold`).set(admin.headers).send({ agentReason, note }),
  release: (admin: TestAdmin, id: string, note = "The details have been checked with the agent") => request(app).post(`/admin/commissions/payments/${id}/release`).set(admin.headers).send({ note }),
  retry: (admin: TestAdmin, id: string) => request(app).post(`/admin/commissions/payments/${id}/retry`).set(admin.headers).send({}),
  requeue: (admin: TestAdmin, id: string, note = "Sending it again with the next batch") => request(app).post(`/admin/commissions/payments/${id}/requeue`).set(admin.headers).send({ note }),
  get: (admin: TestAdmin, id: string) => request(app).get(`/admin/commissions/payments/${id}`).set(admin.headers),
  list: (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/commissions/payments").query(query).set(admin.headers),
  writeOff: (admin: TestAdmin, debtId: string, reason = "The agent has left and the amount is not worth pursuing") => request(app).post(`/admin/commissions/debts/${debtId}/write-off`).set(admin.headers).send({ reason }),
};
