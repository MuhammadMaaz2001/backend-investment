import type { LedgerSourceType, Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";

/**
 * What a ledger transaction was posted for, in words, with the admin screen that shows it. `ledger_transactions.source_id` points at a different
 * table per source type:
 *   investment -> investments; settlement -> maturity_settlements; payout -> payouts (the line); withdrawal -> withdrawals; refund -> refunds;
 *   distribution -> distributions (shown through its profit period); reconciliation -> reconciliations; manual -> ledger_corrections;
 *   commission -> commissions (an accrual or a clawback) OR commission_payments (a payment, its return and its bank fee).
 * A bank fee carries the source of the transaction it belongs to. A few queries per call however many transactions.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export type SourceLinkKind =
  | "investment"
  | "settlement"
  | "payout"
  | "withdrawal"
  | "refund"
  | "profit_period"
  | "reconciliation"
  | "ledger_correction"
  | "commission"
  | "commission_payment";

export interface SourceRef {
  type: LedgerSourceType;
  id: string;
  /** e.g. "Investment BX-100029", "Payout for BX-100029", "Manual correction LC-1A2B3C4D". */
  label: string;
  /** The admin screen to open: its kind and id, plus the record it sits under (a payout's or commission payment's batch, a settlement's investment). */
  link: { kind: SourceLinkKind; id: string; parentId: string | null } | null;
}

const SOURCE_WORDS: Readonly<Record<LedgerSourceType, string>> = {
  investment: "Investment",
  payout: "Payout",
  withdrawal: "Withdrawal",
  commission: "Commission",
  distribution: "Profit",
  manual: "Manual correction",
  reconciliation: "Deposit",
  refund: "Refund",
  settlement: "Settlement",
};

export async function resolveSources(db: Db, sources: { sourceType: LedgerSourceType | null; sourceId: string | null }[]): Promise<Map<string, SourceRef>> {
  const idsOf = (type: LedgerSourceType) => [...new Set(sources.filter((s) => s.sourceType === type && s.sourceId).map((s) => s.sourceId!))];
  const empty = Promise.resolve([]);
  const read = <T>(ids: string[], query: (ids: string[]) => Promise<T[]>) => (ids.length ? query(ids) : (empty as Promise<T[]>));
  const commissionIds = idsOf("commission");

  const [settlements, payouts, withdrawals, refunds, distributions, reconciliations, corrections, commissions, commissionPayments] = await Promise.all([
    read(idsOf("settlement"), (ids) => db.maturitySettlement.findMany({ where: { id: { in: ids } }, select: { id: true, investmentId: true } })),
    read(idsOf("payout"), (ids) => db.payout.findMany({ where: { id: { in: ids } }, select: { id: true, investmentId: true, batchId: true } })),
    read(idsOf("withdrawal"), (ids) => db.withdrawal.findMany({ where: { id: { in: ids } }, select: { id: true, investmentId: true } })),
    read(idsOf("refund"), (ids) => db.refund.findMany({ where: { id: { in: ids } }, select: { id: true, investmentId: true } })),
    read(idsOf("distribution"), (ids) => db.distribution.findMany({ where: { id: { in: ids } }, select: { id: true, investmentId: true, profitPeriodId: true } })),
    read(idsOf("reconciliation"), (ids) => db.reconciliation.findMany({ where: { id: { in: ids } }, select: { id: true, investmentId: true } })),
    read(idsOf("manual"), (ids) => db.ledgerCorrection.findMany({ where: { id: { in: ids } }, select: { id: true, reference: true } })),
    read(commissionIds, (ids) => db.commission.findMany({ where: { id: { in: ids } }, select: { id: true, investmentId: true, agent: { select: { agentCode: true } } } })),
    read(commissionIds, (ids) => db.commissionPayment.findMany({ where: { id: { in: ids } }, select: { id: true, batchId: true, agent: { select: { agentCode: true } } } })),
  ]);

  const investmentIds = [
    ...idsOf("investment"),
    ...[...settlements, ...payouts, ...withdrawals, ...refunds, ...distributions, ...reconciliations, ...commissions].map((r) => r.investmentId).filter((id): id is string => Boolean(id)),
  ];
  const investments = await read([...new Set(investmentIds)], (ids) => db.investment.findMany({ where: { id: { in: ids } }, select: { id: true, internalRef: true } }));
  const refOf = new Map(investments.map((i) => [i.id, i.internalRef]));
  const ref = (investmentId: string | null | undefined) => (investmentId ? (refOf.get(investmentId) ?? null) : null);
  const words = (type: LedgerSourceType, suffix: string | null) => (suffix ? `${SOURCE_WORDS[type]} ${suffix}` : SOURCE_WORDS[type]);

  const out = new Map<string, SourceRef>();
  for (const id of idsOf("investment")) out.set(id, { type: "investment", id, label: words("investment", ref(id)), link: { kind: "investment", id, parentId: null } });
  for (const s of settlements) out.set(s.id, { type: "settlement", id: s.id, label: words("settlement", ref(s.investmentId) && `of ${ref(s.investmentId)}`), link: { kind: "settlement", id: s.id, parentId: s.investmentId } });
  for (const p of payouts) out.set(p.id, { type: "payout", id: p.id, label: words("payout", ref(p.investmentId) && `for ${ref(p.investmentId)}`), link: { kind: "payout", id: p.id, parentId: p.batchId } });
  for (const w of withdrawals) out.set(w.id, { type: "withdrawal", id: w.id, label: words("withdrawal", ref(w.investmentId) && `from ${ref(w.investmentId)}`), link: { kind: "withdrawal", id: w.id, parentId: null } });
  for (const r of refunds) out.set(r.id, { type: "refund", id: r.id, label: words("refund", ref(r.investmentId) && `for ${ref(r.investmentId)}`), link: { kind: "refund", id: r.id, parentId: null } });
  for (const d of distributions) out.set(d.id, { type: "distribution", id: d.id, label: words("distribution", ref(d.investmentId) && `for ${ref(d.investmentId)}`), link: { kind: "profit_period", id: d.profitPeriodId, parentId: null } });
  for (const r of reconciliations) out.set(r.id, { type: "reconciliation", id: r.id, label: words("reconciliation", ref(r.investmentId) && `for ${ref(r.investmentId)}`), link: { kind: "reconciliation", id: r.id, parentId: null } });
  for (const c of corrections) out.set(c.id, { type: "manual", id: c.id, label: words("manual", c.reference), link: { kind: "ledger_correction", id: c.id, parentId: null } });
  for (const c of commissions) out.set(c.id, { type: "commission", id: c.id, label: `Commission on ${ref(c.investmentId) ?? "an investment"} (${c.agent.agentCode})`, link: { kind: "commission", id: c.id, parentId: null } });
  for (const p of commissionPayments) out.set(p.id, { type: "commission", id: p.id, label: `Commission payment to ${p.agent.agentCode}`, link: { kind: "commission_payment", id: p.id, parentId: p.batchId } });

  for (const s of sources) {
    if (!s.sourceType || !s.sourceId || out.has(s.sourceId)) continue;
    out.set(s.sourceId, { type: s.sourceType, id: s.sourceId, label: SOURCE_WORDS[s.sourceType], link: null });
  }
  return out;
}
