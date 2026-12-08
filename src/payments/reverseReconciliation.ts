import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { PaymentTransaction } from "../generated/prisma/client";
import {
  AirwallexError,
  findTransferByRequestId,
  getDeposit,
  getTransfer,
  listDeposits,
  type AirwallexDeposit,
  type AirwallexTransfer,
} from "../lib/airwallex";
import {
  OUTBOUND_COMPLETED_RECHECK_MS,
  OUTBOUND_PENDING_CHECK_AFTER_MS,
  OUTBOUND_SLOW_AFTER_MS,
  OUTBOUND_SUBMITTED_CHECK_AFTER_MS,
  REVERSE_DEPOSIT_GRACE_MS,
  REVERSE_RECONCILIATION_LOOKBACK_DAYS,
} from "../config/constants";
import type { NotificationEventType } from "../notifications/events";
import { alertNewRecords } from "./stuckRecords";
import { isPayoutSendingPaused } from "../payouts/settings";
import { NO_LINKS, resolvePaymentLinks, type RecordLinks } from "./links";

/**
 * Reverse reconciliation: the daily comparison of our own records with what Airwallex says. The
 * webhooks tell us what Airwallex did; nothing else would notice one that never arrived, or a
 * transfer recorded here as sent that Airwallex has no trace of. It reads Airwallex and our tables,
 * repairs nothing, and writes only `reverse_reconciliation_findings` and the once-only admin alerts.
 *
 * ## Inbound - deposits
 * Every deposit Airwallex lists for the last REVERSE_RECONCILIATION_LOOKBACK_DAYS whole UTC days
 * (ending at the start of today) is compared with our inbound `payment_transactions`, matched on
 * `airwallex_ref` = Airwallex's deposit id:
 *   deposit_missing_here   Airwallex settled a deposit we have no record of (older than the grace
 *                          period, so a webhook still on its way is not flagged).
 *   deposit_differs        both have it but disagree: amount, currency, or the state (reversed there,
 *                          or settled there while we show it reversed / a deposit that never settled).
 *   deposit_missing_there  our row, recorded in the window, that Airwallex does not have.
 * Pending and rejected deposits moved no money and are ignored unless we recorded them as received.
 *
 * ## Outbound - transfers (refunds now; payouts, withdrawals and commissions through the same rows)
 * Outbound rows are looked up at Airwallex (by its transfer id, else by our request_id) once they have
 * waited: `pending` 1 hour, `submitted` 6 hours; `completed` ones are re-checked for 30 days after
 * completing (a bank return can arrive weeks later); `failed` ones for 30 days after failing (a send
 * we gave up on may have gone out after all). Disagreements:
 *   transfer_differs         Airwallex says delivered while we wait, failed/cancelled while we show
 *                            sent or completed, anything but delivered while we show completed, has a
 *                            live transfer for a row we show unsent or failed, or amount/currency differ.
 *   transfer_missing_there   no record at Airwallex for a row we show as sent, completed, or still
 *                            unsent after an hour.
 *   transfer_slow            still in flight at Airwallex more than a week after we recorded it sent.
 * An answer that could not be obtained is skipped, never flagged.
 *
 * ## Findings
 * One row per (kind, airwallex_id). A run refreshes what it sees, closes (`resolved_at`) findings whose
 * subject it examined and found in agreement, and reopens one that comes back. Each finding is emailed
 * to payments admins once (the same `stuck_record_alerts` table the stuck-records check uses).
 */

export type ReverseFindingKind =
  | "deposit_missing_here"
  | "deposit_differs"
  | "deposit_missing_there"
  | "transfer_differs"
  | "transfer_missing_there"
  | "transfer_slow"
  // A settlement notice named one of our transfers but its amount or currency was not the transfer's. Recorded
  // when the notice arrives (payments/outbound.ts); the daily comparison closes it once Airwallex's own record agrees with ours.
  | "transfer_event_mismatch";

const DEPOSIT_KINDS: ReverseFindingKind[] = ["deposit_missing_here", "deposit_differs", "deposit_missing_there"];

const ALERT_KIND = (kind: ReverseFindingKind) => `reverse_${kind}`;
const ALERT_TYPE_BY_ALERT_KIND: Record<string, NotificationEventType> = {
  reverse_deposit_missing_here: "payments.reverse_deposit_missing_here",
  reverse_deposit_differs: "payments.reverse_deposit_differs",
  reverse_deposit_missing_there: "payments.reverse_deposit_missing_there",
  reverse_transfer_differs: "payments.reverse_transfer_differs",
  reverse_transfer_missing_there: "payments.reverse_transfer_missing_there",
  reverse_transfer_slow: "payments.reverse_transfer_slow",
  reverse_transfer_event_mismatch: "payments.reverse_transfer_event_mismatch",
};

/** A disagreement found on this run, before it is stored. */
export interface FindingCandidate {
  kind: ReverseFindingKind;
  airwallexId: string;
  paymentTransactionId: string | null;
  ourStatus: string | null;
  airwallexStatus: string | null;
  ourAmount: Prisma.Decimal | null;
  airwallexAmount: Prisma.Decimal | null;
  currency: string | null;
  /** One or two sentences for a person: what is different. No internal names. */
  summary: string;
}

export interface ReverseCheckResult {
  candidates: FindingCandidate[];
  /** Deposit ids and payment ids this run actually looked at - only those can be marked resolved. */
  examinedDepositIds: Set<string>;
  examinedPaymentIds: Set<string>;
  inbound: { window: { from: string; to: string } | null; airwallexDeposits: number; skipped: string | null };
  outbound: { checked: number; couldNotCheck: number };
}

const DELIVERED = new Set(["PAID", "COMPLETED"]);
const DEAD = new Set(["FAILED", "CANCELLED", "REJECTED", "APPROVAL_REJECTED"]);

const usd = (amount: Prisma.Decimal, currency: string | null) => `${amount.toFixed(2)} ${currency ?? ""}`.trim();
const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

// ---------- inbound ----------

type InboundRow = Pick<PaymentTransaction, "id" | "airwallexRef" | "amount" | "currency" | "status" | "createdAt">;

/** One deposit, judged from both sides. Null means they agree (or there is nothing to say). */
export function evaluateDeposit(depositId: string, theirs: AirwallexDeposit | null, ours: InboundRow | null, now: Date): FindingCandidate | null {
  const base = {
    airwallexId: depositId,
    paymentTransactionId: ours?.id ?? null,
    ourStatus: ours?.status ?? null,
    ourAmount: ours?.amount ?? null,
    airwallexAmount: theirs?.amount ?? null,
    airwallexStatus: theirs?.status ?? null,
    currency: theirs?.currency || ours?.currency || null,
  };

  if (!theirs) {
    if (!ours) return null;
    return { ...base, kind: "deposit_missing_there", summary: `We have a payment of ${usd(ours.amount, ours.currency)} recorded as received, but the bank has no record of it.` };
  }

  if (theirs.status === "SETTLED") {
    if (!ours) {
      const old = !theirs.createdAt || now.getTime() - theirs.createdAt.getTime() >= REVERSE_DEPOSIT_GRACE_MS;
      return old ? { ...base, kind: "deposit_missing_here", summary: `The bank received a payment of ${usd(theirs.amount, theirs.currency)} that is not in our records at all.` } : null;
    }
    const problems: string[] = [];
    if (!ours.amount.equals(theirs.amount)) problems.push(`the bank says ${usd(theirs.amount, theirs.currency)} but we recorded ${usd(ours.amount, ours.currency)}`);
    if (ours.currency !== theirs.currency) problems.push(`the bank says the currency is ${theirs.currency} but we recorded ${ours.currency}`);
    if (ours.status === "reversed") problems.push("we show it as taken back by the bank but the bank still shows it as received");
    return problems.length ? { ...base, kind: "deposit_differs", summary: `A received payment is recorded differently: ${problems.join("; ")}.` } : null;
  }

  if (theirs.status === "REVERSED") {
    return ours && ours.status !== "reversed"
      ? { ...base, kind: "deposit_differs", summary: `The bank took back a payment of ${usd(theirs.amount, theirs.currency)} that we still show as received.` }
      : null;
  }

  // Pending or rejected: no money moved, so only a row that says it did is a disagreement.
  return ours
    ? { ...base, kind: "deposit_differs", summary: `We recorded a payment of ${usd(ours.amount, ours.currency)} as received, but the bank shows it as not received.` }
    : null;
}

async function checkInbound(now: Date, result: ReverseCheckResult, window?: { from: Date; to: Date }): Promise<void> {
  const to = window?.to ?? startOfUtcDay(now);
  const from = window?.from ?? new Date(to.getTime() - REVERSE_RECONCILIATION_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  result.inbound.window = { from: from.toISOString(), to: to.toISOString() };

  let listed: AirwallexDeposit[];
  try {
    listed = await listDeposits(from, to);
  } catch (err) {
    if (!(err instanceof AirwallexError)) throw err;
    result.inbound.skipped = err.message;
    return;
  }
  result.inbound.airwallexDeposits = listed.length;

  const listedIds = new Set(listed.map((d) => d.id));
  const ours = await prisma.paymentTransaction.findMany({
    where: { direction: "inbound", airwallexRef: { not: null }, OR: [{ airwallexRef: { in: [...listedIds] } }, { createdAt: { gte: from, lte: to } }] },
    select: { id: true, airwallexRef: true, amount: true, currency: true, status: true, createdAt: true },
  });
  const ourByRef = new Map(ours.map((r) => [r.airwallexRef!, r]));

  const push = (c: FindingCandidate | null) => {
    if (c) result.candidates.push(c);
  };

  for (const deposit of listed) {
    result.examinedDepositIds.add(deposit.id);
    push(evaluateDeposit(deposit.id, deposit, ourByRef.get(deposit.id) ?? null, now));
  }

  // Our rows in the window that the list did not show: ask for each one by id before calling it
  // missing (a deposit created just before the window's edge is simply not in this list).
  const askedFor = new Set<string>();
  const ask = async (depositId: string) => {
    if (askedFor.has(depositId) || listedIds.has(depositId)) return;
    askedFor.add(depositId);
    try {
      const theirs = await getDeposit(depositId);
      result.examinedDepositIds.add(depositId);
      push(evaluateDeposit(depositId, theirs, ourByRef.get(depositId) ?? null, now));
    } catch (err) {
      if (!(err instanceof AirwallexError)) throw err;
    }
  };
  for (const row of ours) if (row.airwallexRef && !listedIds.has(row.airwallexRef) && row.createdAt >= from && row.createdAt <= to) await ask(row.airwallexRef);

  // A deposit already flagged is looked at again even when it has left the window, so it can close.
  const open = await prisma.reverseReconciliationFinding.findMany({ where: { resolvedAt: null, kind: { in: DEPOSIT_KINDS } }, select: { airwallexId: true } });
  for (const f of open) {
    if (!ourByRef.has(f.airwallexId)) {
      const row = await prisma.paymentTransaction.findFirst({
        where: { direction: "inbound", airwallexRef: f.airwallexId },
        select: { id: true, airwallexRef: true, amount: true, currency: true, status: true, createdAt: true },
      });
      if (row) ourByRef.set(f.airwallexId, row);
    }
    await ask(f.airwallexId);
  }
}

// ---------- outbound ----------

async function findAtAirwallex(payment: PaymentTransaction): Promise<AirwallexTransfer | null> {
  if (payment.airwallexRef) {
    try {
      return await getTransfer(payment.airwallexRef);
    } catch (err) {
      if (!(err instanceof AirwallexError) || err.httpStatus !== 404) throw err;
    }
  }
  return payment.requestId ? findTransferByRequestId(payment.requestId) : null;
}

/** One outbound row, judged against what Airwallex says (null = no record). Null result = agreement. */
export function evaluateTransfer(payment: PaymentTransaction, theirs: AirwallexTransfer | null, now: Date): FindingCandidate | null {
  const airwallexId = payment.airwallexRef ?? payment.requestId ?? payment.id;
  const base = {
    airwallexId,
    paymentTransactionId: payment.id,
    ourStatus: payment.status,
    airwallexStatus: theirs?.status ?? null,
    ourAmount: payment.amount,
    airwallexAmount: theirs?.amount ?? null,
    currency: payment.currency,
  };
  const sum = usd(payment.amount, payment.currency);

  if (!theirs) {
    if (payment.status === "failed") return null; // nothing was sent, nothing to find
    return {
      ...base,
      kind: "transfer_missing_there",
      summary:
        payment.status === "pending"
          ? `A transfer of ${sum} was approved more than an hour ago but the bank has no record of it, so it has not been sent.`
          : `We show a transfer of ${sum} as ${payment.status === "completed" ? "delivered" : "sent"}, but the bank has no record of it.`,
    };
  }

  const status = theirs.status;
  const problems: string[] = [];
  if (payment.status === "pending") problems.push(`the bank has a transfer for it (${status.toLowerCase()}) that we have not recorded as sent`);
  else if (payment.status === "failed") {
    if (!DEAD.has(status)) problems.push(`we show it as failed but the bank has it as ${DELIVERED.has(status) ? "delivered" : "still going through"}, so the money may have left`);
  } else if (payment.status === "submitted") {
    if (DELIVERED.has(status)) problems.push("the bank says it was delivered but we still show it as waiting (a notification may have been missed)");
    else if (DEAD.has(status)) problems.push(`the bank says it ${status === "CANCELLED" ? "was cancelled" : "failed"} but we still show it as sent`);
  } else if (payment.status === "completed") {
    if (DEAD.has(status)) problems.push(`we show it as delivered but the bank says it ${status === "CANCELLED" ? "was cancelled" : "failed"}, so the money may have been returned`);
    else if (!DELIVERED.has(status)) problems.push("we show it as delivered but the bank does not yet");
  }
  if (theirs.amount && !theirs.amount.equals(payment.amount)) problems.push(`the bank has ${usd(theirs.amount, theirs.currency)} but we recorded ${sum}`);
  if (theirs.currency && theirs.currency !== payment.currency) problems.push(`the bank has currency ${theirs.currency} but we recorded ${payment.currency}`);

  if (problems.length) return { ...base, kind: "transfer_differs", summary: `A transfer of ${sum} is recorded differently: ${problems.join("; ")}.` };

  if (payment.status === "submitted" && !DELIVERED.has(status) && !DEAD.has(status)) {
    const since = payment.submittedAt ?? payment.createdAt;
    if (now.getTime() - since.getTime() > OUTBOUND_SLOW_AFTER_MS) {
      return { ...base, kind: "transfer_slow", summary: `A transfer of ${sum} sent more than a week ago is still not delivered at the bank (it is ${status.toLowerCase()}).` };
    }
  }
  return null;
}

async function checkOutbound(now: Date, result: ReverseCheckResult): Promise<void> {
  const at = (ms: number) => new Date(now.getTime() - ms);
  // Payouts that are waiting because sending is switched off on purpose are not "approved but never sent".
  const payoutsPaused = await isPayoutSendingPaused();
  const dueRows = await prisma.paymentTransaction.findMany({
    where: {
      direction: "outbound",
      // A payment paid by hand has no transfer at Airwallex to compare with.
      channel: "airwallex",
      OR: [
        { status: "pending", createdAt: { lte: at(OUTBOUND_PENDING_CHECK_AFTER_MS) }, ...(payoutsPaused ? { NOT: { settlesType: "payout" as const } } : {}) },
        { status: "submitted", OR: [{ submittedAt: { lte: at(OUTBOUND_SUBMITTED_CHECK_AFTER_MS) } }, { submittedAt: null, createdAt: { lte: at(OUTBOUND_SUBMITTED_CHECK_AFTER_MS) } }] },
        { status: "completed", completedAt: { gte: at(OUTBOUND_COMPLETED_RECHECK_MS) } },
        { status: "failed", failedAt: { gte: at(OUTBOUND_COMPLETED_RECHECK_MS) } },
      ],
    },
    orderBy: { createdAt: "asc" },
  });
  // A row already flagged is looked at again whatever its age, so the finding can close.
  const openIds = (await prisma.reverseReconciliationFinding.findMany({ where: { resolvedAt: null, paymentTransactionId: { not: null } }, select: { paymentTransactionId: true } }))
    .map((f) => f.paymentTransactionId!)
    .filter((id) => !dueRows.some((r) => r.id === id));
  const reopened = openIds.length ? await prisma.paymentTransaction.findMany({ where: { id: { in: openIds }, direction: "outbound" } }) : [];

  for (const payment of [...dueRows, ...reopened]) {
    let theirs: AirwallexTransfer | null;
    try {
      theirs = await findAtAirwallex(payment);
    } catch (err) {
      if (!(err instanceof AirwallexError)) throw err;
      result.outbound.couldNotCheck += 1;
      continue;
    }
    result.outbound.checked += 1;
    result.examinedPaymentIds.add(payment.id);
    const candidate = evaluateTransfer(payment, theirs, now);
    if (candidate) result.candidates.push(candidate);
  }
}

/** Compares and returns what disagrees; writes nothing. */
export async function compareWithAirwallex(now: Date = new Date(), opts: { window?: { from: Date; to: Date } } = {}): Promise<ReverseCheckResult> {
  const result: ReverseCheckResult = {
    candidates: [],
    examinedDepositIds: new Set(),
    examinedPaymentIds: new Set(),
    inbound: { window: null, airwallexDeposits: 0, skipped: null },
    outbound: { checked: 0, couldNotCheck: 0 },
  };
  await checkInbound(now, result, opts.window);
  await checkOutbound(now, result);
  return result;
}

// ---------- findings ----------

/** Stores what a comparison found and emails payments admins about each new finding once. */
export async function recordFindings(result: ReverseCheckResult, now: Date): Promise<{ open: number; newlyFound: number; resolved: number; newlyAlerted: number }> {
  const seen = new Set(result.candidates.map((c) => `${c.kind}|${c.airwallexId}`));
  let newlyFound = 0;
  let resolved = 0;

  const alertKeys = await prisma.$transaction(async (tx) => {
    const keys: { kind: string; recordId: string }[] = [];
    for (const c of result.candidates) {
      const existing = await tx.reverseReconciliationFinding.findUnique({ where: { kind_airwallexId: { kind: c.kind, airwallexId: c.airwallexId } } });
      const data = {
        paymentTransactionId: c.paymentTransactionId,
        ourStatus: c.ourStatus,
        airwallexStatus: c.airwallexStatus,
        ourAmount: c.ourAmount,
        airwallexAmount: c.airwallexAmount,
        currency: c.currency,
        detail: { summary: c.summary } as Prisma.InputJsonValue,
        lastSeenAt: now,
        resolvedAt: null,
      };
      const row = existing
        ? await tx.reverseReconciliationFinding.update({ where: { id: existing.id }, data })
        : await tx.reverseReconciliationFinding.create({ data: { id: randomUUID(), kind: c.kind, airwallexId: c.airwallexId, firstFoundAt: now, ...data } });
      if (!existing) newlyFound += 1;
      keys.push({ kind: ALERT_KIND(c.kind), recordId: row.id });
    }

    // Close what was examined this run and is no longer in disagreement.
    const open = await tx.reverseReconciliationFinding.findMany({ where: { resolvedAt: null } });
    for (const f of open) {
      if (seen.has(`${f.kind}|${f.airwallexId}`)) continue;
      const examined = DEPOSIT_KINDS.includes(f.kind as ReverseFindingKind)
        ? result.examinedDepositIds.has(f.airwallexId)
        : f.paymentTransactionId !== null && result.examinedPaymentIds.has(f.paymentTransactionId);
      if (!examined) continue;
      await tx.reverseReconciliationFinding.update({ where: { id: f.id }, data: { resolvedAt: now } });
      resolved += 1;
    }
    return keys;
  });

  const newlyAlerted = await alertNewRecords(alertKeys, ALERT_TYPE_BY_ALERT_KIND, now);
  const open = await prisma.reverseReconciliationFinding.count({ where: { resolvedAt: null } });
  return { open, newlyFound, resolved, newlyAlerted };
}

/** A settlement notice that did not match the transfer it named: stored as a finding (one per transfer, refreshed
 * if it happens again) and every payments admin is told once. Changes nothing else. */
export async function recordTransferEventMismatch(payment: PaymentTransaction, airwallexId: string, summary: string, now: Date = new Date()): Promise<void> {
  const row = await prisma.$transaction(async (tx) => {
    const existing = await tx.reverseReconciliationFinding.findUnique({ where: { kind_airwallexId: { kind: "transfer_event_mismatch", airwallexId } } });
    const data = {
      paymentTransactionId: payment.id,
      ourStatus: payment.status,
      ourAmount: payment.amount,
      currency: payment.currency,
      detail: { summary } as Prisma.InputJsonValue,
      lastSeenAt: now,
      resolvedAt: null,
    };
    return existing
      ? tx.reverseReconciliationFinding.update({ where: { id: existing.id }, data })
      : tx.reverseReconciliationFinding.create({ data: { id: randomUUID(), kind: "transfer_event_mismatch", airwallexId, firstFoundAt: now, ...data } });
  });
  await alertNewRecords([{ kind: ALERT_KIND("transfer_event_mismatch"), recordId: row.id }], ALERT_TYPE_BY_ALERT_KIND, now);
}

/** The daily job: compare, store, alert. */
export async function runReverseReconciliation(now: Date = new Date()) {
  const result = await compareWithAirwallex(now);
  const stored = await recordFindings(result, now);
  return { inbound: result.inbound, outbound: result.outbound, ...stored };
}

// ---------- read ----------

export interface ReverseFindingView {
  id: string;
  kind: ReverseFindingKind;
  status: "open" | "resolved";
  summary: string;
  airwallexId: string;
  paymentTransactionId: string | null;
  ourStatus: string | null;
  airwallexStatus: string | null;
  ourAmount: string | null;
  airwallexAmount: string | null;
  currency: string | null;
  firstFoundAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  /** What this finding concerns on our side (refund, reconciliation, investment and its reference), where one exists. */
  links: RecordLinks;
}

export async function listReverseFindings(query: { status: "open" | "resolved" | "all"; page: number; pageSize: number }) {
  const where: Prisma.ReverseReconciliationFindingWhereInput = query.status === "all" ? {} : query.status === "open" ? { resolvedAt: null } : { resolvedAt: { not: null } };
  const [rows, total, openCount] = await Promise.all([
    prisma.reverseReconciliationFinding.findMany({ where, orderBy: [{ firstFoundAt: "desc" }, { id: "asc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.reverseReconciliationFinding.count({ where }),
    prisma.reverseReconciliationFinding.count({ where: { resolvedAt: null } }),
  ]);
  const links = await resolvePaymentLinks(rows.map((r) => r.paymentTransactionId).filter((v): v is string => Boolean(v)));
  const findings: ReverseFindingView[] = rows.map((r) => ({
    id: r.id,
    kind: r.kind as ReverseFindingKind,
    status: r.resolvedAt ? "resolved" : "open",
    summary: ((r.detail as { summary?: string } | null)?.summary) ?? "",
    airwallexId: r.airwallexId,
    paymentTransactionId: r.paymentTransactionId,
    ourStatus: r.ourStatus,
    airwallexStatus: r.airwallexStatus,
    ourAmount: r.ourAmount ? r.ourAmount.toFixed(2) : null,
    airwallexAmount: r.airwallexAmount ? r.airwallexAmount.toFixed(2) : null,
    currency: r.currency,
    firstFoundAt: r.firstFoundAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
    links: (r.paymentTransactionId ? links.get(r.paymentTransactionId) : undefined) ?? NO_LINKS,
  }));
  return { openCount, findings, total, page: query.page, pageSize: query.pageSize };
}
