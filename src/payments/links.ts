import { prisma } from "../lib/prisma";
import type { SettlesType } from "../generated/prisma/client";

/**
 * What a payment record points at on our side, so admin-web can link straight from a stuck record or a
 * finding to the screen that deals with it. Read-only and batched: a handful of queries for any number of
 * payments, never one per row.
 *
 * An incoming deposit leads to its reconciliation, the investment that reconciliation names (when it has
 * one) and the refund raised against that deposit (the one in force, else the most recent). An outgoing
 * transfer leads to the thing it settles - a refund, or a payout's investment - and from the refund to its reconciliation and
 * investment. A later payout/withdrawal/commission is named by `settlesType`/`settlesId`, which every
 * payment carries as recorded (a deposit applied to an investment settles that investment; an outgoing
 * transfer settles whatever it pays). A link that does not exist is null, never guessed.
 */
export interface RecordLinks {
  paymentTransactionId: string | null;
  reconciliationId: string | null;
  refundId: string | null;
  investmentId: string | null;
  /** The investment's reference (BX-...), so a screen can say which investment without a second call. */
  investmentRef: string | null;
  settlesType: SettlesType | null;
  settlesId: string | null;
}

export const NO_LINKS: RecordLinks = {
  paymentTransactionId: null,
  reconciliationId: null,
  refundId: null,
  investmentId: null,
  investmentRef: null,
  settlesType: null,
  settlesId: null,
};

const NOT_IN_FORCE = ["rejected", "cancelled", "returned"];

/** Links for each payment id given. A payment that does not exist is absent from the result. */
export async function resolvePaymentLinks(paymentIds: string[]): Promise<Map<string, RecordLinks>> {
  const ids = [...new Set(paymentIds)];
  const result = new Map<string, RecordLinks>();
  if (ids.length === 0) return result;

  const payments = await prisma.paymentTransaction.findMany({
    where: { id: { in: ids } },
    select: { id: true, direction: true, settlesType: true, settlesId: true },
  });
  const reconciliations = await prisma.reconciliation.findMany({
    where: { paymentTransactionId: { in: payments.map((p) => p.id) } },
    select: { id: true, paymentTransactionId: true, investmentId: true },
  });
  const reconciliationByPayment = new Map(reconciliations.map((r) => [r.paymentTransactionId, r]));

  const settledRefundIds = payments.filter((p) => p.settlesType === "refund" && p.settlesId).map((p) => p.settlesId!);
  const refunds = await prisma.refund.findMany({
    where: { OR: [{ id: { in: settledRefundIds } }, { reconciliationId: { in: reconciliations.map((r) => r.id) } }] },
    select: { id: true, status: true, reconciliationId: true, investmentId: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  });
  const refundById = new Map(refunds.map((r) => [r.id, r]));
  // Per deposit: the refund in force if there is one, else the newest (the list is already newest first).
  const refundByReconciliation = new Map<string, (typeof refunds)[number]>();
  for (const refund of refunds) {
    if (!refund.reconciliationId) continue;
    const held = refundByReconciliation.get(refund.reconciliationId);
    if (!held || (NOT_IN_FORCE.includes(held.status) && !NOT_IN_FORCE.includes(refund.status))) refundByReconciliation.set(refund.reconciliationId, refund);
  }

  const payoutIds = payments.filter((p) => p.settlesType === "payout" && p.settlesId).map((p) => p.settlesId!);
  const payouts = payoutIds.length ? await prisma.payout.findMany({ where: { id: { in: payoutIds } }, select: { id: true, investmentId: true } }) : [];
  const payoutInvestment = new Map(payouts.map((p) => [p.id, p.investmentId]));

  const investmentIds = [...new Set([...reconciliations.map((r) => r.investmentId), ...refunds.map((r) => r.investmentId), ...payouts.map((p) => p.investmentId)].filter((v): v is string => Boolean(v)))];
  const investments = investmentIds.length
    ? await prisma.investment.findMany({ where: { id: { in: investmentIds } }, select: { id: true, internalRef: true } })
    : [];
  const refById = new Map(investments.map((i) => [i.id, i.internalRef]));

  for (const payment of payments) {
    let reconciliationId: string | null = null;
    let refundId: string | null = null;
    let investmentId: string | null = null;

    if (payment.direction === "inbound") {
      const reconciliation = reconciliationByPayment.get(payment.id);
      reconciliationId = reconciliation?.id ?? null;
      investmentId = reconciliation?.investmentId ?? null;
      refundId = reconciliation ? (refundByReconciliation.get(reconciliation.id)?.id ?? null) : null;
    } else if (payment.settlesType === "refund" && payment.settlesId) {
      const refund = refundById.get(payment.settlesId);
      refundId = refund?.id ?? null;
      reconciliationId = refund?.reconciliationId ?? null;
      investmentId = refund?.investmentId ?? null;
    } else if (payment.settlesType === "payout" && payment.settlesId) {
      investmentId = payoutInvestment.get(payment.settlesId) ?? null;
    }

    result.set(payment.id, {
      paymentTransactionId: payment.id,
      reconciliationId,
      refundId,
      investmentId,
      investmentRef: investmentId ? (refById.get(investmentId) ?? null) : null,
      settlesType: payment.settlesType,
      settlesId: payment.settlesId,
    });
  }
  return result;
}

/** Links for reconciliations (by their own ids), for the stuck-record lists that are keyed on one. */
export async function resolveReconciliationLinks(reconciliationIds: string[]): Promise<Map<string, RecordLinks>> {
  const ids = [...new Set(reconciliationIds)];
  if (ids.length === 0) return new Map();
  const rows = await prisma.reconciliation.findMany({ where: { id: { in: ids } }, select: { id: true, paymentTransactionId: true } });
  const byPayment = await resolvePaymentLinks(rows.map((r) => r.paymentTransactionId));
  return new Map(rows.flatMap((r) => (byPayment.has(r.paymentTransactionId) ? [[r.id, byPayment.get(r.paymentTransactionId)!] as const] : [])));
}

/**
 * The payment a webhook event is about: the one the event was finished against, else the one its
 * deposit id or transfer id/request id names. Null when it names none (an unfinished event for a deposit
 * not recorded, or an unknown transfer).
 */
export async function resolveEventPaymentIds(
  events: { id: string; depositId: string | null; paymentTransactionId: string | null; payload: unknown }[],
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const refs = new Set<string>();
  const wanted = events.map((e) => {
    const data = ((e.payload as { data?: Record<string, unknown> } | null)?.data ?? {}) as Record<string, unknown>;
    const keys = [e.depositId, data.id != null ? String(data.id) : null].filter((v): v is string => Boolean(v));
    const requestId = data.request_id != null ? String(data.request_id) : null;
    keys.forEach((k) => refs.add(k));
    return { event: e, keys, requestId };
  });
  const requestIds = wanted.map((w) => w.requestId).filter((v): v is string => Boolean(v));
  const payments = refs.size || requestIds.length
    ? await prisma.paymentTransaction.findMany({
        where: { OR: [{ airwallexRef: { in: [...refs] } }, { requestId: { in: requestIds } }] },
        select: { id: true, airwallexRef: true, requestId: true },
      })
    : [];
  for (const { event, keys, requestId } of wanted) {
    const found =
      event.paymentTransactionId ??
      payments.find((p) => (p.airwallexRef && keys.includes(p.airwallexRef)) || (requestId !== null && p.requestId === requestId))?.id ??
      null;
    result.set(event.id, found);
  }
  return result;
}
