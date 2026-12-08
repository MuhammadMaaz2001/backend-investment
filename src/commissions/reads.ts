import { agentHoldMessage } from "../lib/investorHoldReason";
import { Prisma } from "../generated/prisma/client";
import type { CommissionBatch, CommissionPayment } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { PLATFORM_CURRENCY } from "../config/constants";
import { actorOf, resolveActors } from "../lib/actors";
import { NO_PAYMENT_VIEW, manualViewsFor } from "../payments/manualView";
import { NO_SWITCH_OPTIONS } from "../payments/switchRules";
import type { DestinationFingerprint } from "../payments/destinationCheck";
import { isoDay, todayUtc } from "./dates";
import { dueNowWhere } from "./due";
import { needsManualRelease } from "./holds";
import type { ListAssessmentsQueryInput, ListBatchesQueryInput, ListCommissionsQueryInput, ListDebtsQueryInput, ListPaymentsQueryInput } from "./schema";
import { settleRejectedBatches } from "./batches";

/** Admin reads of commissions, their explanations, batches, payments and debts. Money figures as text with two decimals; admins named as {id, name, email}. */

const ZERO = new Prisma.Decimal(0);
const money = (d: Prisma.Decimal | null | undefined) => (d ?? ZERO).toFixed(2);
const page = (q: { page: number; pageSize: number }) => ({ skip: (q.page - 1) * q.pageSize, take: q.pageSize });

const agentRef = (a: { id: string; agentCode: string; user: { displayName: string | null } }) => ({ id: a.id, code: a.agentCode, name: a.user.displayName });

const COMMISSION_INCLUDE = {
  agent: { include: { user: { select: { displayName: true } } } },
  investor: { select: { id: true, fullName: true } },
  investment: { select: { id: true, internalRef: true } },
} as const;

type CommissionRow = Prisma.CommissionGetPayload<{ include: typeof COMMISSION_INCLUDE }>;

function commissionView(c: CommissionRow) {
  return {
    id: c.id,
    agent: agentRef(c.agent),
    investor: { id: c.investor.id, name: c.investor.fullName },
    investment: { id: c.investment.id, internalRef: c.investment.internalRef },
    status: c.status,
    rate: c.rate.toFixed(2),
    baseAmount: money(c.baseAmount),
    amount: money(c.amount),
    tier: { id: c.tierId, minAmount: money(c.tierMinAmount), maxAmount: c.tierMaxAmount ? money(c.tierMaxAmount) : null },
    payableFrom: isoDay(c.payableFrom),
    clawbackUntil: isoDay(c.clawbackUntil),
    paymentId: c.paymentId,
    paidAt: c.paidAt?.toISOString() ?? null,
    clawedBackAt: c.clawedBackAt?.toISOString() ?? null,
    clawbackReason: c.clawbackReason,
    createdAt: c.createdAt.toISOString(),
  };
}

export async function listCommissions(query: ListCommissionsQueryInput) {
  const where: Prisma.CommissionWhereInput = {
    ...(query.agentId ? { agentId: query.agentId } : {}),
    ...(query.investorId ? { investorId: query.investorId } : {}),
    ...(query.investmentId ? { investmentId: query.investmentId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.dueNow === "true" ? dueNowWhere(todayUtc()) : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.commission.count({ where }),
    prisma.commission.findMany({ where, include: COMMISSION_INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...page(query) }),
  ]);
  return { commissions: rows.map(commissionView), page: query.page, pageSize: query.pageSize, total };
}

export async function getCommission(id: string) {
  const c = await prisma.commission.findUnique({ where: { id }, include: { ...COMMISSION_INCLUDE, assessment: true, events: { orderBy: { createdAt: "asc" } }, debt: true } });
  if (!c) throw new NotFoundError("Commission");
  const actors = await resolveActors(prisma, c.events.map((e) => e.actorId));
  return {
    commission: commissionView(c),
    assessment: assessmentView(c.assessment),
    events: c.events.map((e) => ({ id: e.id, type: e.type, from: e.fromStatus, to: e.toStatus, actorKind: e.actorKind, actor: actorOf(e.actorId, actors), metadata: e.metadata, createdAt: e.createdAt.toISOString() })),
    debt: c.debt ? { id: c.debt.id, amount: money(c.debt.amount), recoveredAmount: money(c.debt.recoveredAmount), status: c.debt.status } : null,
  };
}

function assessmentView(a: Prisma.CommissionAssessmentGetPayload<object>) {
  return {
    id: a.id,
    investmentId: a.investmentId,
    agentId: a.agentId,
    investorId: a.investorId,
    outcome: a.outcome,
    baseAmount: money(a.baseAmount),
    countsTowardTotal: a.countsTowardTotal,
    runningTotalBefore: money(a.runningTotalBefore),
    runningTotalAfter: money(a.runningTotalAfter),
    floorAmount: money(a.floorAmount),
    rules: a.rules as Record<string, unknown>,
    assessedAt: a.assessedAt.toISOString(),
  };
}

export async function listAssessments(query: ListAssessmentsQueryInput) {
  const where: Prisma.CommissionAssessmentWhereInput = {
    ...(query.agentId ? { agentId: query.agentId } : {}),
    ...(query.investorId ? { investorId: query.investorId } : {}),
    ...(query.investmentId ? { investmentId: query.investmentId } : {}),
    ...(query.outcome ? { outcome: query.outcome } : {}),
  };
  const [total, rows] = await Promise.all([prisma.commissionAssessment.count({ where }), prisma.commissionAssessment.findMany({ where, orderBy: [{ assessedAt: "desc" }, { id: "desc" }], ...page(query) })]);
  return { assessments: rows.map(assessmentView), page: query.page, pageSize: query.pageSize, total };
}

// ---------------------------------------------------------------- batches and payments

function batchView(b: CommissionBatch, totals: { payments: number; held: number; commission: Prisma.Decimal; net: Prisma.Decimal }, actors: Map<string, { id: string; name: string | null; email: string | null }>) {
  return {
    id: b.id,
    reference: b.reference,
    status: b.status,
    asOfDate: isoDay(b.asOfDate),
    minimumPayment: money(b.minimumPayment),
    payments: totals.payments,
    heldPayments: totals.held,
    commissionTotal: money(totals.commission),
    netTotal: money(totals.net),
    approvalRequestId: b.approvalRequestId,
    raisedBy: actorOf(b.raisedBy, actors),
    raisedAt: b.raisedAt?.toISOString() ?? null,
    decidedAt: b.decidedAt?.toISOString() ?? null,
    createdAt: b.createdAt.toISOString(),
  };
}

async function batchTotals(ids: string[]) {
  const grouped = await prisma.commissionPayment.groupBy({ by: ["batchId", "status"], where: { batchId: { in: ids }, status: { not: "cancelled" } }, _count: { _all: true }, _sum: { commissionAmount: true, netAmount: true } });
  const out = new Map<string, { payments: number; held: number; commission: Prisma.Decimal; net: Prisma.Decimal }>();
  for (const g of grouped) {
    const t = out.get(g.batchId) ?? { payments: 0, held: 0, commission: ZERO, net: ZERO };
    t.payments += g._count._all;
    if (g.status === "held") t.held += g._count._all;
    else {
      t.commission = t.commission.plus(g._sum.commissionAmount ?? ZERO);
      t.net = t.net.plus(g._sum.netAmount ?? ZERO);
    }
    out.set(g.batchId, t);
  }
  return out;
}

export async function listBatches(query: ListBatchesQueryInput) {
  await settleRejectedBatches();
  const where: Prisma.CommissionBatchWhereInput = query.status ? { status: query.status } : {};
  const [total, rows] = await Promise.all([prisma.commissionBatch.count({ where }), prisma.commissionBatch.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...page(query) })]);
  const totals = await batchTotals(rows.map((r) => r.id));
  const actors = await resolveActors(prisma, rows.map((r) => r.raisedBy));
  return { batches: rows.map((b) => batchView(b, totals.get(b.id) ?? { payments: 0, held: 0, commission: ZERO, net: ZERO }, actors)), page: query.page, pageSize: query.pageSize, total };
}

const PAYMENT_INCLUDE = { agent: { include: { user: { select: { displayName: true } } } }, batch: { select: { reference: true, status: true } }, paymentTransaction: true, _count: { select: { commissions: true } } } as const;
type PaymentRow = Prisma.CommissionPaymentGetPayload<{ include: typeof PAYMENT_INCLUDE }>;

type ManualViews = Awaited<ReturnType<typeof manualViewsFor>>;

function paymentView(p: PaymentRow, actors: Map<string, { id: string; name: string | null; email: string | null }>, manualViews: ManualViews) {
  const d = p.approvedDestination as DestinationFingerprint | null;
  const channel = p.paymentTransaction ? (manualViews.get(p.paymentTransaction.id) ?? NO_PAYMENT_VIEW) : { ...NO_SWITCH_OPTIONS, paymentChannel: null, manual: null };
  return {
    id: p.id,
    batchId: p.batchId,
    batchReference: p.batch.reference,
    agent: agentRef(p.agent),
    status: p.status,
    commissionAmount: money(p.commissionAmount),
    offsetAmount: money(p.offsetAmount),
    grossAmount: money(p.grossAmount),
    taxWithheld: money(p.taxWithheld),
    netAmount: money(p.netAmount),
    heldReason: p.heldReason,
    heldNote: p.heldNote,
    agentReason: p.heldAgentReason,
    agentMessage: agentHoldMessage(p),
    heldBy: actorOf(p.heldBy, actors),
    needsRelease: p.status === "held" && needsManualRelease(p.heldReason),
    destination: d ? { holder: d.holder, bankName: d.bankName, bankCountry: d.bankCountry, accountReference: d.accountReference, detailsChangedAt: d.detailsChangedAt } : null,
    commissionCount: p._count.commissions,
    paymentTransactionId: p.paymentTransactionId,
    paymentChannel: channel.paymentChannel,
    manual: channel.manual,
    canSwitchToManual: channel.canSwitchToManual,
    canSwitchToAirwallex: channel.canSwitchToAirwallex,
    cannotSwitchReason: channel.cannotSwitchReason,
    switchNeedsCheck: channel.switchNeedsCheck,
    paidDate: p.paidDate ? isoDay(p.paidDate) : null,
    currency: PLATFORM_CURRENCY,
    createdAt: p.createdAt.toISOString(),
  };
}

export async function getBatch(id: string) {
  await settleRejectedBatches();
  const batch = await prisma.commissionBatch.findUnique({ where: { id } });
  if (!batch) throw new NotFoundError("Commission batch");
  const payments = await prisma.commissionPayment.findMany({ where: { batchId: id, status: { not: "cancelled" } }, include: PAYMENT_INCLUDE, orderBy: { createdAt: "asc" } });
  const totals = await batchTotals([id]);
  const actors = await resolveActors(prisma, [batch.raisedBy, ...payments.map((p) => p.heldBy)]);
  const manualViews = await manualViewsFor(payments.map((p) => p.paymentTransaction));
  return { batch: batchView(batch, totals.get(id) ?? { payments: 0, held: 0, commission: ZERO, net: ZERO }, actors), payments: payments.map((p) => paymentView(p, actors, manualViews)) };
}

export async function listPayments(query: ListPaymentsQueryInput) {
  await settleRejectedBatches();
  const where: Prisma.CommissionPaymentWhereInput = {
    ...(query.status ? { status: query.status } : { status: { not: "cancelled" } }),
    ...(query.heldReason ? { heldReason: query.heldReason } : {}),
    ...(query.agentId ? { agentId: query.agentId } : {}),
    ...(query.batchId ? { batchId: query.batchId } : {}),
    ...(query.needsAttention === "true" ? { OR: [{ status: "failed" }, { status: "held", heldReason: { in: ["admin_hold", "returned_by_bank"] } }] } : {}),
  };
  const [total, rows] = await Promise.all([prisma.commissionPayment.count({ where }), prisma.commissionPayment.findMany({ where, include: PAYMENT_INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...page(query) })]);
  const actors = await resolveActors(prisma, rows.map((p) => p.heldBy));
  const manualViews = await manualViewsFor(rows.map((p) => p.paymentTransaction));
  return { payments: rows.map((p) => paymentView(p, actors, manualViews)), page: query.page, pageSize: query.pageSize, total };
}

export async function getPayment(id: string) {
  const p = await prisma.commissionPayment.findUnique({ where: { id }, include: PAYMENT_INCLUDE });
  if (!p) throw new NotFoundError("Commission payment");
  const commissions = await prisma.commission.findMany({ where: { paymentId: id }, include: COMMISSION_INCLUDE, orderBy: { createdAt: "asc" } });
  const offsets = await prisma.commissionDebtOffset.findMany({ where: { paymentId: id }, orderBy: { createdAt: "asc" } });
  const actors = await resolveActors(prisma, [p.heldBy]);
  return {
    payment: paymentView(p, actors, await manualViewsFor([p.paymentTransaction])),
    commissions: commissions.map(commissionView),
    offsets: offsets.map((o) => ({ id: o.id, debtId: o.debtId, amount: money(o.amount), createdAt: o.createdAt.toISOString() })),
  };
}

// ---------------------------------------------------------------- debts

type DebtRow = Prisma.CommissionDebtGetPayload<{ include: { agent: { include: { user: { select: { displayName: true } } } } } }>;

function debtView(d: DebtRow, actors: Map<string, { id: string; name: string | null; email: string | null }>) {
  return {
    id: d.id,
    agent: agentRef(d.agent),
    commissionId: d.commissionId,
    amount: money(d.amount),
    recoveredAmount: money(d.recoveredAmount),
    outstanding: money(d.status === "open" ? d.amount.minus(d.recoveredAmount) : ZERO),
    status: d.status,
    reason: d.reason,
    writtenOffBy: actorOf(d.writtenOffBy, actors),
    writtenOffReason: d.writtenOffReason,
    createdAt: d.createdAt.toISOString(),
  };
}

export async function listDebts(query: ListDebtsQueryInput) {
  const where: Prisma.CommissionDebtWhereInput = { ...(query.agentId ? { agentId: query.agentId } : {}), ...(query.status ? { status: query.status } : {}) };
  const [total, rows] = await Promise.all([
    prisma.commissionDebt.count({ where }),
    prisma.commissionDebt.findMany({ where, include: { agent: { include: { user: { select: { displayName: true } } } } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...page(query) }),
  ]);
  const actors = await resolveActors(prisma, rows.map((d) => d.writtenOffBy));
  return { debts: rows.map((d) => debtView(d, actors)), page: query.page, pageSize: query.pageSize, total };
}

export async function getDebt(id: string) {
  const d = await prisma.commissionDebt.findUnique({ where: { id }, include: { agent: { include: { user: { select: { displayName: true } } } } } });
  if (!d) throw new NotFoundError("Debt");
  return { debt: debtView(d, await resolveActors(prisma, [d.writtenOffBy])) };
}
