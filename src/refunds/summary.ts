import { prisma } from "../lib/prisma";
import type { Prisma } from "../generated/prisma/client";

/**
 * The refund, if any, currently in force for each of a set of reconciliations or investments —
 * so their admin reads can say "a refund is in progress" without each read module knowing how
 * refunds work. Only imports the database client, so any module can use it without an import
 * cycle. "In force" is anything except rejected/cancelled/returned (a returned refund's money is back where it was); a refund still waiting on an approval
 * whose approval was rejected is treated as rejected here too (refunds/service.ts marks the row
 * itself lazily).
 */
export interface ActiveRefundSummary {
  id: string;
  status: string;
  /** What the refund was raised against. An investment's own refund and an overpayment's refund are
   * different things even when they sit on the same deposit. */
  sourceType: string;
}

export async function activeRefundSummaries(
  kind: "reconciliation" | "investment",
  ids: string[],
  /** For "investment" only: which of an investment's two kinds of refund. */
  source: "investment" | "overpayment" = "investment",
): Promise<Map<string, ActiveRefundSummary>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.refund.findMany({
    where: {
      status: { notIn: ["rejected", "cancelled", "returned"] },
      ...(kind === "reconciliation" ? { reconciliationId: { in: ids } } : { investmentId: { in: ids }, source }),
    },
    select: { id: true, status: true, source: true, reconciliationId: true, investmentId: true, approvalRequestId: true },
  });

  const approvalIds = rows.filter((r) => r.status === "pending_approval" && r.approvalRequestId).map((r) => r.approvalRequestId!);
  const rejected = new Set(
    approvalIds.length === 0
      ? []
      : (await prisma.approvalRequest.findMany({ where: { id: { in: approvalIds }, status: "rejected" }, select: { id: true } })).map((a) => a.id),
  );

  const map = new Map<string, ActiveRefundSummary>();
  for (const row of rows) {
    if (row.status === "pending_approval" && row.approvalRequestId && rejected.has(row.approvalRequestId)) continue;
    const key = kind === "reconciliation" ? row.reconciliationId : row.investmentId;
    if (key) map.set(key, { id: row.id, status: row.status, sourceType: row.source });
  }
  return map;
}

/**
 * The excess of an overpayment that activation set aside in suspense, read from the posting that set
 * it aside — the ledger is the record of it, not a recomputation from the two amounts. Null when the
 * investment never had one (it was not overpaid, or is not activated yet).
 */
export async function findOverpaymentExcess(db: Prisma.TransactionClient | typeof prisma, investmentId: string): Promise<Prisma.Decimal | null> {
  const transaction = await db.ledgerTransaction.findFirst({
    where: { type: "overpayment_routed_to_suspense", sourceType: "investment", sourceId: investmentId },
    include: { postings: { include: { account: { select: { accountType: true } } } } },
  });
  const posting = transaction?.postings.find((p) => p.direction === "debit" && p.account.accountType === "suspense");
  return posting ? posting.amount : null;
}

export type OverpaymentState = "held" | "refund_in_progress" | "refunded";

export interface OverpaymentSummary {
  /** The amount above the committed principal, set aside at activation. */
  excess: string;
  /**
   * held: still in suspense, no refund raised. refund_in_progress: a refund exists but the bank has
   * not accepted it (waiting for approval, approved and being sent, or failed). refunded: the bank
   * has accepted the transfer, so the excess is cleared from suspense; the refund's own status says
   * whether it has arrived yet.
   */
  state: OverpaymentState;
  refund: ActiveRefundSummary | null;
}

/** An investment's overpayment, or null when it has none. Computed on read — nothing is stored on
 * the investment, which a refund of its excess never changes. */
export async function overpaymentSummary(investmentId: string): Promise<OverpaymentSummary | null> {
  const excess = await findOverpaymentExcess(prisma, investmentId);
  if (!excess) return null;

  const refund = (await activeRefundSummaries("investment", [investmentId], "overpayment")).get(investmentId) ?? null;
  const state: OverpaymentState = !refund ? "held" : refund.status === "sent" || refund.status === "completed" ? "refunded" : "refund_in_progress";
  return { excess: excess.toFixed(2), state, refund };
}
