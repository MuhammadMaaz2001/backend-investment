import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { PLATFORM_CURRENCY } from "../config/constants";
import { MANUAL_KINDS, type ManualKind } from "./manualPaid";
import type { ManualQueueQuery } from "./manualSchema";

/**
 * The work list for money paid by hand: every outbound payment on the manual channel, with where it stands.
 *   to_record               approved, set to be paid by hand, nobody has recorded it yet
 *   awaiting_confirmation   a record is waiting for a second administrator
 *   recorded                paid by hand and confirmed
 *   returned                recorded as paid, then the bank sent it back (the item is held for a fresh decision)
 * Every count a dashboard shows for it is the size of this list with the same filters (manualQueueWhere).
 */

type QueueState = "to_record" | "awaiting_confirmation" | "recorded" | "returned";

const kindOf = (settlesType: string | null): ManualKind | null => ((MANUAL_KINDS as readonly string[]).includes(settlesType ?? "") ? (settlesType as ManualKind) : null);

export function manualQueueWhere(query: Pick<ManualQueueQuery, "kind" | "state">): Prisma.PaymentTransactionWhereInput {
  const base: Prisma.PaymentTransactionWhereInput = {
    direction: "outbound",
    channel: "manual",
    settlesType: query.kind ? query.kind : { in: [...MANUAL_KINDS] },
  };
  const live = { manualRecordItems: { some: { active: true } } } satisfies Prisma.PaymentTransactionWhereInput;
  switch (query.state) {
    case "to_record":
      return { ...base, status: { in: ["pending", "failed"] }, manualRequestId: null, NOT: live };
    case "awaiting_confirmation":
      return { ...base, ...live };
    case "recorded":
      return { ...base, status: "completed", manualRequestId: { not: null } };
    case "returned":
      return { ...base, status: "failed", manualRequestId: { not: null } };
    default:
      return base;
  }
}

async function payees(rows: { settlesType: string | null; settlesId: string | null }[]): Promise<Map<string, { payee: string | null; reference: string | null }>> {
  const out = new Map<string, { payee: string | null; reference: string | null }>();
  const ids = (kind: ManualKind) => rows.filter((r) => r.settlesType === kind && r.settlesId).map((r) => r.settlesId!);
  const [payouts, withdrawals, refunds, commissions] = await Promise.all([
    prisma.payout.findMany({ where: { id: { in: ids("payout") } }, select: { id: true, investment: { select: { internalRef: true, investor: { select: { fullName: true } } } } } }),
    prisma.withdrawal.findMany({ where: { id: { in: ids("withdrawal") } }, select: { id: true, investment: { select: { internalRef: true, investor: { select: { fullName: true } } } } } }),
    prisma.refund.findMany({ where: { id: { in: ids("refund") } }, select: { id: true, investment: { select: { internalRef: true } }, investor: { select: { fullName: true } } } }),
    prisma.commissionPayment.findMany({ where: { id: { in: ids("commission") } }, select: { id: true, agent: { select: { agentCode: true } }, batch: { select: { reference: true } } } }),
  ]);
  for (const p of payouts) out.set(p.id, { payee: p.investment.investor.fullName, reference: p.investment.internalRef });
  for (const w of withdrawals) out.set(w.id, { payee: w.investment.investor.fullName, reference: w.investment.internalRef });
  for (const r of refunds) out.set(r.id, { payee: r.investor?.fullName ?? "The sender of an unmatched deposit", reference: r.investment?.internalRef ?? null });
  for (const c of commissions) out.set(c.id, { payee: `Agent ${c.agent.agentCode}`, reference: c.batch.reference });
  return out;
}

export async function listManualQueue(query: ManualQueueQuery) {
  const where = manualQueueWhere(query);
  const [total, rows] = await Promise.all([
    prisma.paymentTransaction.count({ where }),
    prisma.paymentTransaction.findMany({
      where,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      include: { manualRecordItems: { where: { active: true }, include: { record: { select: { approvalRequestId: true } } } } },
    }),
  ]);
  const names = await payees(rows);
  const items = rows.flatMap((row) => {
    const kind = kindOf(row.settlesType);
    if (!kind) return [];
    const live = row.manualRecordItems[0] ?? null;
    const state: QueueState = live ? "awaiting_confirmation" : row.status === "completed" && row.manualRequestId ? "recorded" : row.status === "failed" && row.manualRequestId ? "returned" : "to_record";
    const info = names.get(row.settlesId ?? "");
    return [
      {
        paymentId: row.id,
        kind,
        itemId: row.settlesId,
        reference: info?.reference ?? row.internalRef,
        payee: info?.payee ?? null,
        amount: row.amount.toFixed(2),
        currency: row.currency || PLATFORM_CURRENCY,
        channel: "manual" as const,
        status: row.status,
        state,
        pendingRequestId: live?.record.approvalRequestId ?? null,
        recorded: row.manualRequestId
          ? { paidOn: row.paidOn ? row.paidOn.toISOString().slice(0, 10) : null, sendingAccount: row.sendingAccount, bankReference: row.bankReference, fee: row.fees ? row.fees.toFixed(2) : null }
          : null,
        // Back to the bank network only while nothing was recorded or is waiting, and only where Airwallex exists.
        canSwitchToAirwallex: env.AIRWALLEX_CONNECTED && !live && !row.manualRequestId && ["pending", "failed"].includes(row.status),
        createdAt: row.createdAt.toISOString(),
      },
    ];
  });
  return { items, page: query.page, pageSize: query.pageSize, total };
}

/** Suggestions for the free-text account fields: what staff typed before, most recent first. */
export async function recentManualAccounts() {
  const [sending, receiving] = await Promise.all([
    prisma.paymentTransaction.findMany({ where: { channel: "manual", direction: "outbound", sendingAccount: { not: null } }, select: { sendingAccount: true }, orderBy: { createdAt: "desc" }, take: 200 }),
    prisma.paymentTransaction.findMany({ where: { channel: "manual", direction: "inbound", receivingAccount: { not: null } }, select: { receivingAccount: true }, orderBy: { createdAt: "desc" }, take: 200 }),
  ]);
  const distinct = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => !!v))].slice(0, 20);
  return { sendingAccounts: distinct(sending.map((s) => s.sendingAccount)), receivingAccounts: distinct(receiving.map((r) => r.receivingAccount)) };
}
