import { Prisma } from "../generated/prisma/client";
import type { Payout, PayoutBatch, PaymentTransaction } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { NO_PAYMENT_VIEW, manualViewsFor } from "../payments/manualView";
import { NotFoundError } from "../errors/AppError";
import { PLATFORM_CURRENCY } from "../config/constants";
import { resolveActors, type ActorRef } from "../lib/actors";
import { investorHoldMessage } from "../lib/investorHoldReason";
import { normalizeRfidFilter } from "../investors/rfidFormat";
import type { DestinationFingerprint } from "../payments/destinationCheck";
import { isoDay, startOfUtcDay } from "./cadence";
import { holdReasonText, releaseRolesFor, AUTO_CLEARING_HOLD_REASONS } from "./holds";
import { planInvestments } from "./planning";
import { getPayoutSettings } from "./settings";
import { settleRejectedBatches } from "./batchSettle";
import type { ListBatchesQueryInput, ListLinesQueryInput, ListWaitingQueryInput } from "./adminSchema";

const ZERO = new Prisma.Decimal(0);
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- lines

const LINE_INCLUDE = {
  batch: { select: { id: true, reference: true, status: true } },
  paymentTransaction: true,
  investment: {
    select: {
      id: true,
      internalRef: true,
      payoutFrequency: true,
      package: { select: { name: true } },
      investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } },
    },
  },
} satisfies Prisma.PayoutInclude;

type LineRow = Prisma.PayoutGetPayload<{ include: typeof LINE_INCLUDE }>;

/** True for a hold a person must release; every other hold clears itself at the next build. */
export const needsManualRelease = (reason: string | null) => reason !== null && !AUTO_CLEARING_HOLD_REASONS.includes(reason as never);

function describeDestination(shown: DestinationFingerprint | null, currentChangedAt: Date | null | undefined, now: Date) {
  if (!shown) return null;
  const changedAt = shown.detailsChangedAt;
  const daysAgo = changedAt ? Math.max(0, Math.floor((now.getTime() - Date.parse(changedAt)) / DAY_MS)) : null;
  const detailsNote = daysAgo === null ? "When these bank details were last changed was not recorded." : daysAgo === 0 ? "The investor's bank details were changed today." : `The investor's bank details were changed ${daysAgo} ${daysAgo === 1 ? "day" : "days"} ago.`;
  const nowChanged = currentChangedAt ? currentChangedAt.toISOString() : null;
  return {
    accountHolder: shown.holder,
    bankName: shown.bankName,
    bankCountry: shown.bankCountry,
    accountReference: shown.accountReference,
    detailsChangedAt: changedAt,
    detailsNote,
    changedSinceShown: currentChangedAt !== undefined && nowChanged !== changedAt,
  };
}

async function shapeLines(rows: LineRow[]) {
  const now = new Date();
  const actors = await resolveActors(prisma, rows.map((r) => r.heldBy));
  const accountIds = [...new Set(rows.map((r) => (r.approvedDestination as DestinationFingerprint | null)?.accountId).filter((v): v is string => Boolean(v)))];
  const accounts = accountIds.length === 0 ? [] : await prisma.investingAccount.findMany({ where: { id: { in: accountIds } }, select: { id: true, detailsChangedAt: true } });
  const changedAt = new Map(accounts.map((a) => [a.id, a.detailsChangedAt]));
  const manualViews = await manualViewsFor(rows.map((r) => r.paymentTransaction));
  return rows.map((r) => {
    const shown = r.approvedDestination as DestinationFingerprint | null;
    const payment: PaymentTransaction | null = r.paymentTransaction;
    return {
      id: r.id,
      status: r.status,
      batch: r.batch ? { id: r.batch.id, reference: r.batch.reference, status: r.batch.status } : null,
      investment: { id: r.investment.id, internalRef: r.investment.internalRef, packageName: r.investment.package.name, payoutFrequency: r.investment.payoutFrequency },
      investor: { id: r.investment.investor.id, name: r.investment.investor.fullName, email: r.investment.investor.user.email, rfid: r.investment.investor.investorRfid },
      cadenceEnd: isoDay(r.cadenceEnd),
      isFinal: r.isFinal,
      coveredFrom: isoDay(r.coveredFrom),
      coveredThrough: isoDay(r.coveredThrough),
      grossAmount: r.grossAmount.toFixed(2),
      taxWithheld: r.taxWithheld.toFixed(2),
      netAmount: r.netAmount.toFixed(2),
      currency: PLATFORM_CURRENCY,
      heldReason: r.heldReason,
      heldReasonText: r.heldReason ? holdReasonText(r.heldReason) : null,
      heldNote: r.heldNote,
      heldInvestorReason: r.heldInvestorReason,
      heldInvestorMessage: investorHoldMessage(r),
      heldBy: r.heldBy ? (actors.get(r.heldBy) ?? { id: r.heldBy, name: null, email: null }) : null,
      heldAt: r.heldAt ? r.heldAt.toISOString() : null,
      returnedAt: r.returnedAt ? r.returnedAt.toISOString() : null,
      canRelease: r.status === "held" && needsManualRelease(r.heldReason),
      releaseRoles: r.status === "held" ? releaseRolesFor(r.heldReason) : [],
      destination: describeDestination(shown, shown ? changedAt.get(shown.accountId) : undefined, now),
      payment: payment
        ? { id: payment.id, ...(manualViews.get(payment.id) ?? NO_PAYMENT_VIEW), status: payment.status, failureReason: payment.failureReason, airwallexTransferId: payment.airwallexRef, submittedAt: payment.submittedAt ? payment.submittedAt.toISOString() : null, completedAt: payment.completedAt ? payment.completedAt.toISOString() : null }
        : null,
      paidDate: r.paidDate ? isoDay(r.paidDate) : null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  });
}

export function buildLinesWhere(query: Pick<ListLinesQueryInput, "status" | "heldReason" | "batchId" | "investmentId" | "rfid" | "needsAttention">): Prisma.PayoutWhereInput {
  const and: Prisma.PayoutWhereInput[] = [];
  if (query.status) and.push({ status: query.status });
  if (query.heldReason) and.push({ heldReason: query.heldReason });
  if (query.batchId) and.push({ batchId: query.batchId });
  if (query.investmentId) and.push({ investmentId: query.investmentId });
  if (query.rfid !== undefined) and.push({ investment: { investor: { investorRfid: normalizeRfidFilter(query.rfid) ?? "no-such-rfid" } } });
  if (query.needsAttention === "true") and.push({ OR: [{ status: "failed" }, { status: "held", heldReason: "returned_by_bank" }] });
  return and.length > 0 ? { AND: and } : {};
}

export async function listLines(query: ListLinesQueryInput) {
  await settleRejectedBatches();
  const where = buildLinesWhere(query);
  const [rows, total] = await Promise.all([
    prisma.payout.findMany({ where, include: LINE_INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.payout.count({ where }),
  ]);
  return { payouts: await shapeLines(rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getLine(id: string) {
  await settleRejectedBatches();
  const row = await prisma.payout.findUnique({ where: { id }, include: LINE_INCLUDE });
  if (!row) throw new NotFoundError("Payout");
  const [line] = await shapeLines([row]);
  const dists = await prisma.distribution.findMany({ where: { payoutId: id }, include: { profitPeriod: { select: { periodStart: true, periodEnd: true, package: { select: { name: true } } } } }, orderBy: { id: "asc" } });
  return {
    payout: {
      ...line,
      distributions: dists
        .sort((a, b) => a.profitPeriod.periodStart.getTime() - b.profitPeriod.periodStart.getTime())
        .map((d) => ({ id: d.id, periodStart: isoDay(d.profitPeriod.periodStart), periodEnd: isoDay(d.profitPeriod.periodEnd), creditedAmount: d.creditedAmount.toFixed(2), packageName: d.profitPeriod.package.name })),
    },
  };
}

// ---------------------------------------------------------------- batches

async function batchViews(batches: PayoutBatch[]) {
  if (batches.length === 0) return [];
  const ids = batches.map((b) => b.id);
  const grouped = await prisma.payout.groupBy({ by: ["batchId", "status"], where: { batchId: { in: ids } }, _count: { _all: true }, _sum: { netAmount: true } });
  const actors = await resolveActors(prisma, batches.flatMap((b) => [b.builtBy, b.raisedBy]));
  const actor = (id: string | null): ActorRef | null => (id ? (actors.get(id) ?? { id, name: null, email: null }) : null);
  return batches.map((b) => {
    const mine = grouped.filter((g) => g.batchId === b.id);
    const counts: Record<string, number> = {};
    let payable = ZERO;
    let heldTotal = ZERO;
    for (const g of mine) {
      counts[g.status] = g._count._all;
      const sum = g._sum.netAmount ?? ZERO;
      if (g.status === "held") heldTotal = heldTotal.plus(sum);
      else if (g.status !== "cancelled") payable = payable.plus(sum);
    }
    return {
      id: b.id,
      reference: b.reference,
      status: b.status,
      asOfDate: isoDay(b.asOfDate),
      minimumPayout: b.minimumPayout.toFixed(2),
      buildSource: b.buildSource,
      builtBy: actor(b.builtBy),
      approvalRequestId: b.approvalRequestId,
      raisedBy: actor(b.raisedBy),
      raisedAt: b.raisedAt ? b.raisedAt.toISOString() : null,
      decidedAt: b.decidedAt ? b.decidedAt.toISOString() : null,
      createdAt: b.createdAt.toISOString(),
      counts,
      payableTotal: payable.toFixed(2),
      heldTotal: heldTotal.toFixed(2),
    };
  });
}

export async function batchViewById(id: string) {
  const batch = await prisma.payoutBatch.findUnique({ where: { id } });
  return batch ? (await batchViews([batch]))[0] : null;
}

export async function listBatches(query: ListBatchesQueryInput) {
  await settleRejectedBatches();
  const where: Prisma.PayoutBatchWhereInput = query.status ? { status: query.status } : {};
  const [rows, total] = await Promise.all([
    prisma.payoutBatch.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.payoutBatch.count({ where }),
  ]);
  return { batches: await batchViews(rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getBatch(id: string) {
  await settleRejectedBatches();
  const batch = await prisma.payoutBatch.findUnique({ where: { id } });
  if (!batch) throw new NotFoundError("Payout batch");
  const rows = await prisma.payout.findMany({ where: { batchId: id }, include: LINE_INCLUDE, orderBy: [{ status: "asc" }, { id: "asc" }] });
  return { batch: (await batchViews([batch]))[0], lines: await shapeLines(rows) };
}

// ---------------------------------------------------------------- waiting for a profit period

type WaitingRow = {
  investmentId: string;
  internalRef: string;
  investor: { id: string; name: string; rfid: string | null };
  package: { id: string; name: string };
  payoutFrequency: string;
  reason: "waiting_for_period" | "below_minimum";
  cadenceEnd: string;
  isFinal: boolean;
  coveredFrom: string;
  firstUncoveredDay: string | null;
  creditedUnpaid: string;
};

/** Every investment whose next payout is due but cannot be built: no published profit period covers it, or the amount
 * is under the minimum and rolls over. Computed with the same planner the builder uses, as of today. */
export async function computeWaiting(): Promise<WaitingRow[]> {
  const today = startOfUtcDay(new Date());
  const settings = await getPayoutSettings();
  const investments = await prisma.investment.findMany({
    where: { status: { in: ["active", "matured"] }, payoutFrequency: { not: null }, startDate: { not: null }, maturityDate: { not: null }, payouts: { none: { status: { in: ["pending_approval", "approved", "sent", "failed", "scheduled", "held"] } } } },
    include: { package: { select: { id: true, name: true } }, investor: { select: { id: true, fullName: true, investorRfid: true } } },
    orderBy: { id: "asc" },
  });
  const states = await planInvestments(prisma, investments, today);
  const rows: WaitingRow[] = [];
  for (const inv of investments) {
    const s = states.get(inv.id)!;
    const base = { investmentId: inv.id, internalRef: inv.internalRef, investor: { id: inv.investor.id, name: inv.investor.fullName, rfid: inv.investor.investorRfid }, package: inv.package, payoutFrequency: inv.payoutFrequency! };
    if (s.plan.kind === "waiting_for_period") {
      rows.push({ ...base, reason: "waiting_for_period", cadenceEnd: isoDay(s.plan.cadenceEnd), isFinal: s.plan.isFinal, coveredFrom: isoDay(s.plan.coveredFrom), firstUncoveredDay: isoDay(s.plan.firstUncoveredDay), creditedUnpaid: s.unpaidTotal.toFixed(2) });
    } else if (s.plan.kind === "line" && !s.plan.isFinal && s.gross.lt(settings.minimumPayout)) {
      rows.push({ ...base, reason: "below_minimum", cadenceEnd: isoDay(s.plan.cadenceEnd), isFinal: false, coveredFrom: isoDay(s.plan.coveredFrom), firstUncoveredDay: null, creditedUnpaid: s.gross.toFixed(2) });
    }
  }
  return rows;
}

export async function listWaiting(query: ListWaitingQueryInput) {
  let rows = await computeWaiting();
  if (query.reason) rows = rows.filter((r) => r.reason === query.reason);
  if (query.packageId) rows = rows.filter((r) => r.package.id === query.packageId);
  const byPackage = new Map<string, { packageId: string; name: string; investments: number; firstUncoveredDay: string | null }>();
  for (const r of rows) {
    const p = byPackage.get(r.package.id) ?? { packageId: r.package.id, name: r.package.name, investments: 0, firstUncoveredDay: null };
    p.investments += 1;
    if (r.firstUncoveredDay && (!p.firstUncoveredDay || r.firstUncoveredDay < p.firstUncoveredDay)) p.firstUncoveredDay = r.firstUncoveredDay;
    byPackage.set(r.package.id, p);
  }
  const start = (query.page - 1) * query.pageSize;
  return {
    investments: rows.slice(start, start + query.pageSize),
    packages: [...byPackage.values()].sort((a, b) => a.name.localeCompare(b.name)),
    total: rows.length,
    page: query.page,
    pageSize: query.pageSize,
  };
}

// ---------------------------------------------------------------- counts for the dashboard (each is the size of the list it links to)

export async function countBatchesPendingApproval(): Promise<number> {
  await settleRejectedBatches();
  return prisma.payoutBatch.count({ where: { status: "pending_approval" } });
}
export const countHeldLines = () => prisma.payout.count({ where: buildLinesWhere({ status: "held" }) });
export const countLinesNeedingAttention = () => prisma.payout.count({ where: buildLinesWhere({ needsAttention: "true" }) });
export const countApprovedUnsentLines = () => prisma.payout.count({ where: buildLinesWhere({ status: "approved" }) });
export async function countWaitingInvestments(): Promise<number> {
  return (await listWaiting({ reason: "waiting_for_period", page: 1, pageSize: 1 })).total;
}

export type { Payout };
