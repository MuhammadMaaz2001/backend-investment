import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { resolveOwnInvestorProfile } from "../investors/service";
import { LEGACY_FIRST_DEPOSIT_KEY } from "../investments/depositKeys";
import { decodeCursor, encodeCursor, isBefore, newestFirst } from "./activity";

/**
 * The investor's money transactions: only money that moved between their bank and the company, and only while it still stands. In: a deposit
 * applied to one of their investments (the first standing one on an investment is `deposit_received`, any later one a `top_up_received`). Out: a
 * payout paid, a withdrawal paid, a refund sent. "In" and "out" are as seen from the investor's the company account.
 *
 * The amounts and moments come from the same ledger entries as the account statement (statements/entries.ts), and the same refunds count (of a
 * funded investment, or an overpayment's excess). Nothing else is read: no accrual, buffer, advance or the company share, no fee the company bore and no
 * shortfall it absorbed. Something that no longer stands is left out rather than shown with its undoing: a deposit taken back off the investment
 * (by the bank or an administrator), a payout or withdrawal the bank returned (it shows again once paid again), a refund that failed or came back.
 */

export type TransactionKind = "deposit_received" | "top_up_received" | "payout_paid" | "withdrawal_paid" | "refund_sent";

interface Item {
  id: string;
  at: Date;
  kind: TransactionKind;
  amount: Prisma.Decimal;
  investmentId: string;
}

const ZERO = new Prisma.Decimal(0);
const IN_KINDS: ReadonlySet<TransactionKind> = new Set(["deposit_received", "top_up_received"]);

/** Every standing transaction of these investments, in no order. An investor holds few enough that the whole list is read and paged here. */
async function loadItems(investorId: string, investmentIds: string[]): Promise<Item[]> {
  if (investmentIds.length === 0) return [];
  const items: Item[] = [];

  // Deposits: each funds-received entry not reversed since (detach writes `deposit_reversed:<that entry's id>`; the old whole-investment
  // reversal used `deposit_reversed:<investment id>` and only ever reversed the old first-deposit key).
  const received = await prisma.ledgerTransaction.findMany({
    where: { type: "deposit_received", sourceType: "investment", sourceId: { in: investmentIds } },
    select: {
      id: true,
      sourceId: true,
      idempotencyKey: true,
      createdAt: true,
      postings: { where: { direction: "debit", account: { ownerType: "investor", ownerId: investorId, accountType: "pending_deposit" } }, select: { amount: true } },
    },
  });
  const reversals = new Set(
    (await prisma.ledgerTransaction.findMany({ where: { type: "deposit_reversed", sourceType: "investment", sourceId: { in: investmentIds } }, select: { idempotencyKey: true } })).map((r) => r.idempotencyKey),
  );
  const standing = received
    .filter((r) => r.sourceId && !reversals.has(`deposit_reversed:${r.id}`) && !(r.idempotencyKey === LEGACY_FIRST_DEPOSIT_KEY(r.sourceId) && reversals.has(`deposit_reversed:${r.sourceId}`)))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
  const seen = new Set<string>();
  for (const r of standing) {
    const amount = r.postings.reduce((t, p) => t.plus(p.amount), ZERO);
    if (amount.isZero()) continue;
    const kind = seen.has(r.sourceId!) ? "top_up_received" : "deposit_received";
    seen.add(r.sourceId!);
    items.push({ id: `deposit:${r.id}`, at: r.createdAt, kind, amount, investmentId: r.sourceId! });
  }

  // A payout or withdrawal is paid at its settlement entry; one the bank returned is no longer paid (and points at its next payment's entry once paid again).
  const payouts = await prisma.payout.findMany({
    where: { investmentId: { in: investmentIds }, status: "paid", ledgerTransactionId: { not: null } },
    select: { id: true, investmentId: true, netAmount: true, ledgerTransaction: { select: { createdAt: true } } },
  });
  for (const p of payouts) if (p.ledgerTransaction) items.push({ id: `payout:${p.id}`, at: p.ledgerTransaction.createdAt, kind: "payout_paid", amount: p.netAmount, investmentId: p.investmentId });

  const withdrawals = await prisma.withdrawal.findMany({
    where: { investorId, investmentId: { in: investmentIds }, status: "paid", ledgerTransactionId: { not: null } },
    select: { id: true, investmentId: true, amount: true, ledgerTransaction: { select: { createdAt: true } } },
  });
  for (const w of withdrawals) if (w.ledgerTransaction) items.push({ id: `withdrawal:${w.id}`, at: w.ledgerTransaction.createdAt, kind: "withdrawal_paid", amount: w.amount, investmentId: w.investmentId });

  // A refund is sent when the bank accepted it (its ledger entry); one that failed or came back is not.
  const refunds = await prisma.refund.findMany({
    where: { investorId, investmentId: { in: investmentIds }, source: { in: ["investment", "overpayment"] }, status: { in: ["sent", "completed"] } },
    select: { id: true, investmentId: true, amount: true },
  });
  if (refunds.length > 0) {
    const entries = await prisma.ledgerTransaction.findMany({
      where: { type: "refund_sent", sourceType: "refund", sourceId: { in: refunds.map((r) => r.id) } },
      select: { sourceId: true, createdAt: true },
      orderBy: { createdAt: "desc" },
    });
    const latest = new Map<string, Date>();
    for (const e of entries) if (e.sourceId && !latest.has(e.sourceId)) latest.set(e.sourceId, e.createdAt);
    for (const r of refunds) {
      const at = latest.get(r.id);
      if (at && r.investmentId) items.push({ id: `refund:${r.id}`, at, kind: "refund_sent", amount: r.amount, investmentId: r.investmentId });
    }
  }
  return items;
}

export async function getTransactions(userId: string, query: { limit: number; before?: string }) {
  const investor = await resolveOwnInvestorProfile(userId);
  const cursor = query.before ? decodeCursor(query.before, "transaction list") : null;
  const investments = await prisma.investment.findMany({ where: { investorId: investor.id }, select: { id: true, internalRef: true } });
  const refOf = new Map(investments.map((i) => [i.id, i.internalRef]));

  const all = (await loadItems(investor.id, investments.map((i) => i.id))).filter((i) => !cursor || isBefore(i, cursor)).sort(newestFirst);
  const page = all.slice(0, query.limit);
  return {
    items: page.map((i) => ({
      id: i.id,
      at: i.at.toISOString(),
      kind: i.kind,
      direction: IN_KINDS.has(i.kind) ? ("in" as const) : ("out" as const),
      amount: i.amount.toFixed(2),
      investmentId: i.investmentId,
      internalRef: refOf.get(i.investmentId) ?? "",
    })),
    nextCursor: all.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
  };
}
