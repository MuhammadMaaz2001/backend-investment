import { prisma } from "../lib/prisma";
import { ValidationError } from "../errors/AppError";
import { resolveOwnInvestorProfile } from "../investors/service";

/**
 * The investor's recent activity: a feed of things that happened to their own investments, in words they would use.
 * Only what the investor was part of or told about: committed, signed, funds received, activated, a payout sent, a payout
 * paid and a refund sent. Internal events (awaiting approval, a shortfall, a reversal, a payout held or returned, anything an
 * administrator did) are never read, and no event names an actor. Dates are the moment each thing happened.
 */

export type ActivityType = "committed" | "signed" | "funds_received" | "activated" | "payout_sent" | "payout_paid" | "refund_sent";

export interface ActivityItem {
  id: string;
  at: Date;
  type: ActivityType;
  investmentId: string;
  internalRef: string;
  amount: string | null;
}

const EVENT_TYPES = { created: "committed", agreement_signed: "signed", funds_received: "funds_received", activated: "activated" } as const;

interface Cursor {
  at: Date;
  id: string;
}

export function encodeCursor(item: Pick<ActivityItem, "at" | "id">): string {
  return Buffer.from(`${item.at.toISOString()}|${item.id}`).toString("base64url");
}

export function decodeCursor(raw: string, listName = "activity list"): Cursor {
  const [at, ...rest] = Buffer.from(raw, "base64url").toString("utf8").split("|");
  const id = rest.join("|");
  const date = new Date(at);
  if (!at || !id || Number.isNaN(date.getTime())) throw new ValidationError({ formErrors: [], fieldErrors: { before: [`That is not a place in the ${listName}.`] } });
  return { at: date, id };
}

/** Newest first; on the same instant, by id, so a page boundary never splits or repeats an item. */
export const newestFirst = (a: Pick<ActivityItem, "at" | "id">, b: Pick<ActivityItem, "at" | "id">) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
export const isBefore = (item: Pick<ActivityItem, "at" | "id">, cursor: Cursor) => newestFirst(item, cursor) > 0;

type TimeFilter = Date | { lt: Date } | undefined;

export async function getActivity(userId: string, query: { limit: number; before?: string }) {
  const investor = await resolveOwnInvestorProfile(userId);
  const cursor = query.before ? decodeCursor(query.before) : null;
  const investments = await prisma.investment.findMany({ where: { investorId: investor.id }, select: { id: true, internalRef: true } });
  const refOf = new Map(investments.map((i) => [i.id, i.internalRef]));
  const investmentIds = investments.map((i) => i.id);
  // Each source is read a page deeper than asked (so after merging there is always enough to fill a page and to know if
  // more remain), strictly before the cursor's moment; what shares that exact moment is read in full and judged by id.
  const take = query.limit + 1;
  const items: ActivityItem[] = [];
  const push = (item: Omit<ActivityItem, "internalRef">) => items.push({ ...item, internalRef: refOf.get(item.investmentId) ?? "" });

  const read = async (at: TimeFilter, limit: number | undefined) => {
    const events = await prisma.investmentEvent.findMany({
      where: { investmentId: { in: investmentIds }, type: { in: Object.keys(EVENT_TYPES) as (keyof typeof EVENT_TYPES)[] }, createdAt: at },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    });
    for (const e of events) {
      const type = EVENT_TYPES[e.type as keyof typeof EVENT_TYPES];
      const received = (e.metadata as { amountReceived?: string } | null)?.amountReceived;
      push({ id: `event:${e.id}`, at: e.createdAt, type, investmentId: e.investmentId, amount: type === "funds_received" && received ? received : null });
    }

    // A payout is "sent" from the moment the bank accepted the transfer, and "paid" from the settlement entry. One returned or held
    // afterwards is no longer either.
    const sent = await prisma.payout.findMany({
      where: { investmentId: { in: investmentIds }, status: { in: ["sent", "paid"] }, paymentTransaction: { submittedAt: at ?? { not: null } } },
      select: { id: true, investmentId: true, netAmount: true, paymentTransaction: { select: { submittedAt: true } } },
      orderBy: [{ paymentTransaction: { submittedAt: "desc" } }, { id: "desc" }],
      take: limit,
    });
    for (const p of sent) {
      if (p.paymentTransaction?.submittedAt) push({ id: `payout_sent:${p.id}`, at: p.paymentTransaction.submittedAt, type: "payout_sent", investmentId: p.investmentId, amount: p.netAmount.toFixed(2) });
    }
    const paid = await prisma.payout.findMany({
      where: { investmentId: { in: investmentIds }, status: "paid", ledgerTransaction: { createdAt: at } },
      select: { id: true, investmentId: true, netAmount: true, ledgerTransaction: { select: { createdAt: true } } },
      orderBy: [{ ledgerTransaction: { createdAt: "desc" } }, { id: "desc" }],
      take: limit,
    });
    for (const p of paid) {
      if (p.ledgerTransaction) push({ id: `payout_paid:${p.id}`, at: p.ledgerTransaction.createdAt, type: "payout_paid", investmentId: p.investmentId, amount: p.netAmount.toFixed(2) });
    }

    // A refund is "sent" when the bank accepted it, which is when its ledger entry was written; one that failed or came back is not.
    const refunds = await prisma.refund.findMany({
      where: { investorId: investor.id, investmentId: { in: investmentIds }, status: { in: ["sent", "completed"] } },
      select: { id: true, investmentId: true, amount: true },
    });
    if (refunds.length > 0) {
      const entries = await prisma.ledgerTransaction.findMany({
        where: { type: "refund_sent", sourceType: "refund", sourceId: { in: refunds.map((r) => r.id) }, createdAt: at },
        select: { sourceId: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      });
      const latest = new Map<string, Date>();
      for (const e of entries) if (e.sourceId && !latest.has(e.sourceId)) latest.set(e.sourceId, e.createdAt);
      for (const r of refunds) {
        const when = latest.get(r.id);
        if (when && r.investmentId) push({ id: `refund_sent:${r.id}`, at: when, type: "refund_sent", investmentId: r.investmentId, amount: r.amount.toFixed(2) });
      }
    }
  };

  await read(cursor ? { lt: cursor.at } : undefined, take);
  if (cursor) await read(cursor.at, undefined);

  const merged = items.filter((i) => !cursor || isBefore(i, cursor)).sort(newestFirst);
  const page = merged.slice(0, query.limit);
  return {
    items: page.map((i) => ({ id: i.id, at: i.at.toISOString(), type: i.type, investmentId: i.investmentId, internalRef: i.internalRef, amount: i.amount })),
    nextCursor: merged.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
  };
}
