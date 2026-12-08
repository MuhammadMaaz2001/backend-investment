import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { addMonthsUtc, isoDay, parseDay, todayUtc } from "../commissions/dates";
import { getCommissionSettings } from "../commissions/settings";
import { loadBook, paginate, stageCounts } from "./book";
import { capabilityProgress } from "./passes";
import { PIPELINE_STAGES } from "./pipeline";
import { agentHoldMessage } from "../lib/investorHoldReason";
import type { CreateNoteInput, ListNotesQueryInput, ListOwnCommissionsQueryInput, ListOwnInvestorsQueryInput, ListOwnPaymentsQueryInput, UpdateNoteInput } from "./portalSchema";
import { BRAND } from "../config/brand";

/**
 * What an agent reads and does for themselves. Every function takes the agent's USER id from the verified session and resolves their profile
 * from it - nothing here accepts an agent id from a request, so there is no "someone else's agent" to ask for. An investor, commission or note that
 * is not theirs is a 404, the same as one that does not exist (they cannot tell the two apart).
 */

const ZERO = new Prisma.Decimal(0);
const money = (d: Prisma.Decimal | null | undefined) => (d ?? ZERO).toFixed(2);

export async function resolveOwnAgent(userId: string) {
  const agent = await prisma.agentProfile.findUnique({ where: { userId }, include: { user: { select: { displayName: true, email: true } } } });
  if (!agent) throw new NotFoundError("Agent");
  return agent;
}

const LAPSE_TEXT: Record<string, string> = {
  licence_expired: `Your licence has expired. Send your renewal to ${BRAND.company} and ask for your account to be reinstated.`,
  capability_target_missed: "The investor and capital targets for the last review period were not met.",
  admin_set: `Your account was lapsed by ${BRAND.company}.`,
};

export async function getOwnProfile(userId: string) {
  const a = await resolveOwnAgent(userId);
  const settings = await getCommissionSettings();
  const today = todayUtc();
  const { minInvestors, minClearedCapital, reviewMonths } = settings.capability;
  const start = a.capabilityPeriodStartedOn;
  const end = start && reviewMonths !== null ? addMonthsUtc(start, reviewMonths) : null;
  const progress = start && end ? await capabilityProgress(prisma, a.id, start, end) : null;
  const days = a.licenceExpiresOn ? Math.round((a.licenceExpiresOn.getTime() - today.getTime()) / 86_400_000) : null;
  return {
    id: a.id,
    code: a.agentCode,
    name: a.user.displayName,
    email: a.user.email,
    licence: { expiresOn: a.licenceExpiresOn ? isoDay(a.licenceExpiresOn) : null, daysToExpiry: days, expired: days !== null && days < 0 },
    lapse: a.lapsedAt && a.lapseReason ? { since: a.lapsedAt.toISOString(), reason: a.lapseReason, message: LAPSE_TEXT[a.lapseReason] } : null,
    // The investor counts and the period only. No capital figure, cleared or targeted, pending the board: with one or two investors a total
    // gives each investment's amount away.
    capability:
      reviewMonths !== null && (minInvestors !== null || minClearedCapital !== null) && start && end
        ? { periodStartedOn: isoDay(start), periodEndsOn: isoDay(end), targetInvestors: minInvestors, eligibleInvestors: progress?.eligibleInvestors ?? 0 }
        : null,
  };
}

export async function getOwnDashboard(userId: string) {
  const a = await resolveOwnAgent(userId);
  const book = await loadBook(prisma, a.id);
  const byStatus = await prisma.commission.groupBy({ by: ["status"], where: { agentId: a.id }, _sum: { amount: true } });
  const sum = (s: string) => money(byStatus.find((b) => b.status === s)?._sum.amount);
  const debts = await prisma.commissionDebt.findMany({ where: { agentId: a.id, status: "open" }, select: { amount: true, recoveredAmount: true } });
  const owed = debts.reduce((t, d) => t.plus(d.amount).minus(d.recoveredAmount), ZERO);
  return {
    investors: book.length,
    pipeline: stageCounts(book),
    commission: { accrued: sum("accrued"), pendingApproval: sum("pending_approval"), approved: sum("approved"), paid: sum("paid"), clawedBack: sum("clawed_back") },
    owedBack: owed.toFixed(2),
  };
}

// ---------------------------------------------------------------- the book

export async function listOwnInvestors(userId: string, query: ListOwnInvestorsQueryInput) {
  const a = await resolveOwnAgent(userId);
  // The agent's search matches the name only: an email or an RFID is not theirs to look up.
  const rows = (await loadBook(prisma, a.id, { stage: query.stage })).filter((r) => !query.search || r.fullName.toLowerCase().includes(query.search.toLowerCase()));
  const p = paginate(rows, query.page, query.pageSize);
  return { investors: p.items.map(ownInvestor), page: p.page, pageSize: p.pageSize, total: p.total };
}

function ownInvestor(r: Awaited<ReturnType<typeof loadBook>>[number]) {
  return { id: r.investorId, name: r.fullName, country: r.country, stage: r.stage, flags: r.flags, linkedSince: r.linkedSince?.toISOString() ?? null };
}

export async function getOwnInvestor(userId: string, investorId: string) {
  const a = await resolveOwnAgent(userId);
  const row = (await loadBook(prisma, a.id)).find((r) => r.investorId === investorId);
  if (!row) throw new NotFoundError("Investor");
  const commissions = await prisma.commission.findMany({ where: { agentId: a.id, investorId }, include: { investment: { select: { internalRef: true } }, investor: { select: { id: true, fullName: true } } }, orderBy: { createdAt: "desc" } });
  return { investor: ownInvestor(row), commissions: commissions.map(ownCommission) };
}

/** The pipeline board: every stage, with its investors (name, country and flags). */
export async function getOwnPipeline(userId: string) {
  const a = await resolveOwnAgent(userId);
  const book = await loadBook(prisma, a.id);
  return { stages: PIPELINE_STAGES.map((stage) => ({ stage, count: book.filter((r) => r.stage === stage).length, investors: book.filter((r) => r.stage === stage).map(ownInvestor) })) };
}

// ---------------------------------------------------------------- commission

type OwnCommissionRow = Prisma.CommissionGetPayload<{ include: { investment: { select: { internalRef: true } }; investor: { select: { id: true; fullName: true } } } }>;

function ownCommission(c: OwnCommissionRow) {
  return {
    id: c.id,
    investor: { id: c.investor.id, name: c.investor.fullName },
    investmentRef: c.investment.internalRef,
    status: c.status,
    amount: money(c.amount),
    payableFrom: isoDay(c.payableFrom),
    paidAt: c.paidAt?.toISOString() ?? null,
    clawedBackAt: c.clawedBackAt?.toISOString() ?? null,
    clawbackReason: c.clawbackReason,
    createdAt: c.createdAt.toISOString(),
  };
}

export async function listOwnCommissions(userId: string, query: ListOwnCommissionsQueryInput) {
  const a = await resolveOwnAgent(userId);
  const where: Prisma.CommissionWhereInput = { agentId: a.id, ...(query.status ? { status: query.status } : {}), ...(query.investorId ? { investorId: query.investorId } : {}) };
  const [total, rows] = await Promise.all([
    prisma.commission.count({ where }),
    prisma.commission.findMany({ where, include: { investment: { select: { internalRef: true } }, investor: { select: { id: true, fullName: true } } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  return { commissions: rows.map(ownCommission), page: query.page, pageSize: query.pageSize, total };
}

export async function getOwnCommission(userId: string, id: string) {
  const a = await resolveOwnAgent(userId);
  const c = await prisma.commission.findFirst({ where: { id, agentId: a.id }, include: { investment: { select: { internalRef: true } }, investor: { select: { id: true, fullName: true } }, events: { orderBy: { createdAt: "asc" } } } });
  if (!c) throw new NotFoundError("Commission");
  // The history says what happened and when; who did it (an administrator) and the details of any payment are not the agent's to see.
  return { commission: ownCommission(c), history: c.events.map((e) => ({ type: e.type, at: e.createdAt.toISOString() })) };
}

export async function listOwnDebts(userId: string) {
  const a = await resolveOwnAgent(userId);
  const rows = await prisma.commissionDebt.findMany({ where: { agentId: a.id }, include: { commission: { select: { investment: { select: { internalRef: true } } } } }, orderBy: { createdAt: "desc" } });
  return {
    debts: rows.map((d) => ({
      id: d.id,
      investmentRef: d.commission.investment.internalRef,
      amount: money(d.amount),
      recoveredAmount: money(d.recoveredAmount),
      outstanding: money(d.status === "open" ? d.amount.minus(d.recoveredAmount) : ZERO),
      status: d.status,
      reason: d.reason,
      createdAt: d.createdAt.toISOString(),
    })),
  };
}

// ---------------------------------------------------------------- payments

const PAYMENT_INCLUDE = {
  batch: { select: { reference: true } },
  commissions: { select: { id: true, investment: { select: { internalRef: true } }, investor: { select: { fullName: true } } }, orderBy: { id: "asc" } },
} as const;
type OwnPaymentRow = Prisma.CommissionPaymentGetPayload<{ include: typeof PAYMENT_INCLUDE }>;

/**
 * One of the agent's commission payments. What it paid (commission, less what was owed back, gross, tax, net), the commissions it covered, and,
 * when an administrator held it, the plain reason picked for the agent from the fixed list - never the note, who held it, or the kind of hold the
 * system placed (a system hold shows as held with no reason). No bank detail, no transfer id.
 */
function ownPayment(p: OwnPaymentRow) {
  return {
    id: p.id,
    batchReference: p.batch.reference,
    status: p.status,
    paidDate: p.paidDate ? isoDay(p.paidDate) : null,
    commissionAmount: money(p.commissionAmount),
    offsetAmount: money(p.offsetAmount),
    grossAmount: money(p.grossAmount),
    taxWithheld: money(p.taxWithheld),
    netAmount: money(p.netAmount),
    holdMessage: agentHoldMessage(p),
    commissions: p.commissions.map((c) => ({ id: c.id, investmentRef: c.investment.internalRef, investorName: c.investor.fullName })),
    createdAt: p.createdAt.toISOString(),
  };
}

/** A cancelled payment is what is left when two were merged in a draft: it paid nothing, so it is not the agent's to see. */
const VISIBLE_PAYMENT = { status: { not: "cancelled" as const } };

export async function listOwnPayments(userId: string, query: ListOwnPaymentsQueryInput) {
  const a = await resolveOwnAgent(userId);
  const where: Prisma.CommissionPaymentWhereInput = { agentId: a.id, ...VISIBLE_PAYMENT, ...(query.status ? { status: query.status } : {}) };
  const [total, rows] = await Promise.all([
    prisma.commissionPayment.count({ where }),
    prisma.commissionPayment.findMany({ where, include: PAYMENT_INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  return { payments: rows.map(ownPayment), page: query.page, pageSize: query.pageSize, total };
}

export async function getOwnPayment(userId: string, id: string) {
  const a = await resolveOwnAgent(userId);
  const p = await prisma.commissionPayment.findFirst({ where: { id, agentId: a.id, ...VISIBLE_PAYMENT }, include: PAYMENT_INCLUDE });
  if (!p) throw new NotFoundError("Payment");
  return { payment: ownPayment(p) };
}

// ---------------------------------------------------------------- notes and reminders

const noteView = (n: Prisma.AgentNoteGetPayload<{ include: { investor: { select: { id: true; fullName: true } } } }>) => ({
  id: n.id,
  body: n.body,
  investor: n.investor ? { id: n.investor.id, name: n.investor.fullName } : null,
  remindOn: n.remindOn ? isoDay(n.remindOn) : null,
  doneAt: n.doneAt?.toISOString() ?? null,
  createdAt: n.createdAt.toISOString(),
});
const NOTE_INCLUDE = { investor: { select: { id: true, fullName: true } } } as const;

async function assertOwnInvestor(agentId: string, investorId: string): Promise<void> {
  const found = await prisma.investorProfile.findFirst({ where: { id: investorId, referredByAgentId: agentId }, select: { id: true } });
  if (!found) throw new NotFoundError("Investor");
}

/** Which open notes a `due` filter means, against today's date in UTC. A done note is never due. */
function dueWhere(due: NonNullable<ListNotesQueryInput["due"]>, today: Date): Prisma.AgentNoteWhereInput {
  const remindOn = due === "overdue" ? { lt: today } : due === "today" ? { equals: today } : { gt: today };
  return { doneAt: null, remindOn };
}

export async function listOwnNotes(userId: string, query: ListNotesQueryInput) {
  const a = await resolveOwnAgent(userId);
  const where: Prisma.AgentNoteWhereInput = {
    AND: [
      { agentId: a.id },
      query.investorId ? { investorId: query.investorId } : {},
      query.open === "true" ? { doneAt: null } : {},
      query.due ? dueWhere(query.due, todayUtc()) : {},
    ],
  };
  // remindOn: soonest first, notes without a reminder last; otherwise newest first.
  const orderBy: Prisma.AgentNoteOrderByWithRelationInput[] =
    query.sort === "remindOn" ? [{ remindOn: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }, { id: "desc" }] : [{ createdAt: "desc" }, { id: "desc" }];
  const [total, rows] = await Promise.all([
    prisma.agentNote.count({ where }),
    prisma.agentNote.findMany({ where, include: NOTE_INCLUDE, orderBy, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  return { notes: rows.map(noteView), page: query.page, pageSize: query.pageSize, total };
}

export async function createOwnNote(userId: string, input: CreateNoteInput) {
  const a = await resolveOwnAgent(userId);
  if (input.investorId) await assertOwnInvestor(a.id, input.investorId);
  const now = new Date();
  const note = await prisma.agentNote.create({
    data: { agentId: a.id, investorId: input.investorId ?? null, body: input.body, remindOn: input.remindOn ? parseDay(input.remindOn) : null, createdAt: now, updatedAt: now },
    include: NOTE_INCLUDE,
  });
  return { note: noteView(note) };
}

export async function updateOwnNote(userId: string, id: string, input: UpdateNoteInput) {
  const a = await resolveOwnAgent(userId);
  const own = await prisma.agentNote.findFirst({ where: { id, agentId: a.id }, select: { id: true, doneAt: true } });
  if (!own) throw new NotFoundError("Note");
  const now = new Date();
  const note = await prisma.agentNote.update({
    where: { id },
    data: {
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.remindOn !== undefined ? { remindOn: input.remindOn ? parseDay(input.remindOn) : null } : {}),
      ...(input.done !== undefined ? { doneAt: input.done ? (own.doneAt ?? now) : null } : {}),
      updatedAt: now,
    },
    include: NOTE_INCLUDE,
  });
  return { note: noteView(note) };
}

export async function deleteOwnNote(userId: string, id: string) {
  const a = await resolveOwnAgent(userId);
  const done = await prisma.agentNote.deleteMany({ where: { id, agentId: a.id } });
  if (done.count === 0) throw new NotFoundError("Note");
}
