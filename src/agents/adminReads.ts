import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { SIGN_IN_BLOCKED_STATUSES } from "../config/constants";
import { NotFoundError } from "../errors/AppError";
import { resolveActors, actorOf } from "../lib/actors";
import { isoDay, todayUtc, addMonthsUtc } from "../commissions/dates";
import { getCommissionSettings } from "../commissions/settings";
import { loadBook, paginate, stageCounts } from "./book";
import { capabilityProgress } from "./passes";
import type { ListAgentInvestorsQueryInput, ListAgentsQueryInput, ListLinksQueryInput } from "./adminSchema";

type AgentRow = Prisma.AgentProfileGetPayload<{ include: { user: true } }>;
const ZERO = new Prisma.Decimal(0);
const isBlocked = (status: string) => SIGN_IN_BLOCKED_STATUSES.includes(status);

function statusOf(user: { status: string; passwordPending: boolean }): "invited" | "active" | "deactivated" {
  return isBlocked(user.status) ? "deactivated" : user.passwordPending ? "invited" : "active";
}

function licenceOf(a: Pick<AgentRow, "licenceNumber" | "licenceAuthority" | "licenceExpiresOn">, today: Date) {
  const days = a.licenceExpiresOn ? Math.round((a.licenceExpiresOn.getTime() - today.getTime()) / 86_400_000) : null;
  return { number: a.licenceNumber, authority: a.licenceAuthority, expiresOn: a.licenceExpiresOn ? isoDay(a.licenceExpiresOn) : null, daysToExpiry: days, expired: days !== null && days < 0 };
}

async function baseView(a: AgentRow, extras: { investors: number; invitationExpiresAt: Date | null; actors: Map<string, { id: string; name: string | null; email: string | null }> }) {
  const today = todayUtc();
  return {
    id: a.id,
    userId: a.userId,
    code: a.agentCode,
    name: a.user.displayName,
    email: a.user.email,
    status: statusOf(a.user),
    mfaEnrolled: a.user.twoFactorEnabled && !!a.user.twoFactorSecret,
    lastSignInAt: a.user.lastSignInAt?.toISOString() ?? null,
    invitationExpiresAt: statusOf(a.user) === "invited" ? (extras.invitationExpiresAt?.toISOString() ?? null) : null,
    licence: licenceOf(a, today),
    lapse: a.lapsedAt && a.lapseReason ? { lapsedAt: a.lapsedAt.toISOString(), reason: a.lapseReason, note: a.lapseNote, by: actorOf(a.lapsedBy, extras.actors) } : null,
    investors: extras.investors,
    createdAt: a.createdAt.toISOString(),
  };
}

async function invitationExpiries(userIds: string[]): Promise<Map<string, Date>> {
  if (userIds.length === 0) return new Map();
  const rows = await prisma.adminInvitation.findMany({ where: { userId: { in: userIds }, usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } }, select: { userId: true, expiresAt: true } });
  return new Map(rows.map((r) => [r.userId, r.expiresAt]));
}

export async function listAgents(query: ListAgentsQueryInput) {
  const and: Prisma.AgentProfileWhereInput[] = [];
  if (query.status === "invited") and.push({ user: { passwordPending: true, status: { notIn: [...SIGN_IN_BLOCKED_STATUSES] as never[] } } });
  if (query.status === "active") and.push({ user: { passwordPending: false, status: { notIn: [...SIGN_IN_BLOCKED_STATUSES] as never[] } } });
  if (query.status === "deactivated") and.push({ user: { status: { in: [...SIGN_IN_BLOCKED_STATUSES] as never[] } } });
  if (query.lapsed === "true") and.push({ lapsedAt: { not: null } });
  if (query.lapsed === "false") and.push({ lapsedAt: null });
  if (query.search) {
    and.push({ OR: [{ agentCode: { contains: query.search, mode: "insensitive" } }, { user: { email: { contains: query.search, mode: "insensitive" } } }, { user: { displayName: { contains: query.search, mode: "insensitive" } } }] });
  }
  const where: Prisma.AgentProfileWhereInput = and.length ? { AND: and } : {};
  const [total, rows] = await Promise.all([
    prisma.agentProfile.count({ where }),
    prisma.agentProfile.findMany({ where, include: { user: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  const counts = await prisma.investorProfile.groupBy({ by: ["referredByAgentId"], where: { referredByAgentId: { in: rows.map((r) => r.id) } }, _count: { _all: true } });
  const countOf = new Map(counts.map((c) => [c.referredByAgentId, c._count._all]));
  const expiries = await invitationExpiries(rows.map((r) => r.userId));
  const actors = await resolveActors(prisma, rows.map((r) => r.lapsedBy));
  const agents = await Promise.all(rows.map((r) => baseView(r, { investors: countOf.get(r.id) ?? 0, invitationExpiresAt: expiries.get(r.userId) ?? null, actors })));
  return { agents, page: query.page, pageSize: query.pageSize, total };
}

export async function getAgent(id: string) {
  const a = await prisma.agentProfile.findUnique({ where: { id }, include: { user: true, bankAccount: true } });
  if (!a) throw new NotFoundError("Agent");
  const settings = await getCommissionSettings();
  const book = await loadBook(prisma, id);
  const actors = await resolveActors(prisma, [a.lapsedBy]);
  const expiries = await invitationExpiries([a.userId]);
  const view = await baseView(a, { investors: book.length, invitationExpiresAt: expiries.get(a.userId) ?? null, actors });

  const byStatus = await prisma.commission.groupBy({ by: ["status"], where: { agentId: id }, _sum: { amount: true } });
  const sum = (s: string) => (byStatus.find((b) => b.status === s)?._sum.amount ?? ZERO).toFixed(2);
  const debts = await prisma.commissionDebt.findMany({ where: { agentId: id, status: "open" }, select: { amount: true, recoveredAmount: true } });
  const owed = debts.reduce((t, d) => t.plus(d.amount).minus(d.recoveredAmount), ZERO);
  const introduced = await prisma.commissionAssessment.aggregate({ where: { agentId: id, outcome: { not: "reinvestment" } }, _sum: { baseAmount: true } });
  const active = await prisma.investment.aggregate({ where: { agentId: id, status: { in: ["active", "matured"] } }, _sum: { principal: true } });

  const { minInvestors, minClearedCapital, reviewMonths } = settings.capability;
  const start = a.capabilityPeriodStartedOn;
  const progress = start && reviewMonths !== null ? await capabilityProgress(prisma, id, start, addMonthsUtc(start, reviewMonths)) : null;

  return {
    ...view,
    pipeline: stageCounts(book),
    capital: { introduced: (introduced._sum.baseAmount ?? ZERO).toFixed(2), active: (active._sum.principal ?? ZERO).toFixed(2) },
    commissions: { accrued: sum("accrued"), pendingApproval: sum("pending_approval"), approved: sum("approved"), paid: sum("paid"), clawedBack: sum("clawed_back"), owedBack: owed.toFixed(2) },
    bank: { status: a.bankAccount?.validationStatus ?? ("none" as const), changedAt: a.bankAccount?.detailsChangedAt?.toISOString() ?? null },
    capability: {
      periodStartedOn: start ? isoDay(start) : null,
      reviewMonths,
      targetInvestors: minInvestors,
      targetClearedCapital: minClearedCapital ? minClearedCapital.toFixed(2) : null,
      progress: progress ? { eligibleInvestors: progress.eligibleInvestors, clearedCapital: progress.clearedCapital.toFixed(2) } : null,
    },
  };
}

export async function listAgentInvestors(agentId: string, query: ListAgentInvestorsQueryInput) {
  if (!(await prisma.agentProfile.findUnique({ where: { id: agentId }, select: { id: true } }))) throw new NotFoundError("Agent");
  const rows = await loadBook(prisma, agentId, { stage: query.stage, search: query.search });
  const page = paginate(rows, query.page, query.pageSize);
  return {
    investors: page.items.map((r) => ({
      investorId: r.investorId,
      name: r.fullName,
      email: r.email,
      rfid: r.rfid,
      country: r.country,
      stage: r.stage,
      flags: r.flags,
      linkedSince: r.linkedSince?.toISOString() ?? null,
      activeCapital: r.activeCapital.toFixed(2),
    })),
    page: page.page,
    pageSize: page.pageSize,
    total: page.total,
  };
}

export async function listCapabilityPeriods(agentId: string) {
  if (!(await prisma.agentProfile.findUnique({ where: { id: agentId }, select: { id: true } }))) throw new NotFoundError("Agent");
  const rows = await prisma.agentCapabilityPeriod.findMany({ where: { agentId }, orderBy: { periodStart: "desc" }, take: 100 });
  return {
    periods: rows.map((p) => ({
      id: p.id,
      periodStart: isoDay(p.periodStart),
      periodEnd: isoDay(p.periodEnd),
      eligibleInvestors: p.eligibleInvestors,
      clearedCapital: p.clearedCapital.toFixed(2),
      targetInvestors: p.targetInvestors,
      targetClearedCapital: p.targetClearedCapital ? p.targetClearedCapital.toFixed(2) : null,
      met: p.met,
      evaluatedAt: p.evaluatedAt.toISOString(),
    })),
  };
}

export async function listLapseHistory(agentId: string) {
  if (!(await prisma.agentProfile.findUnique({ where: { id: agentId }, select: { id: true } }))) throw new NotFoundError("Agent");
  const rows = await prisma.agentLapseEvent.findMany({ where: { agentId }, orderBy: { createdAt: "desc" }, take: 100 });
  const actors = await resolveActors(prisma, rows.map((r) => r.actorId));
  return { events: rows.map((e) => ({ id: e.id, type: e.type as "lapsed" | "reinstated", reason: e.reason, note: e.note, by: actorOf(e.actorId, actors), createdAt: e.createdAt.toISOString() })) };
}

export async function listLinks(query: ListLinksQueryInput) {
  const { settleRejectedLinks } = await import("./referral");
  await settleRejectedLinks();
  const where: Prisma.AgentReferralLinkWhereInput = {
    ...(query.investorId ? { investorId: query.investorId } : {}),
    ...(query.agentId ? { OR: [{ agentId: query.agentId }, { previousAgentId: query.agentId }] } : {}),
    ...(query.status ? { status: query.status } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.agentReferralLink.count({ where }),
    prisma.agentReferralLink.findMany({
      where,
      include: { investor: { select: { id: true, fullName: true, investorRfid: true } }, agent: { include: { user: { select: { displayName: true } } } }, previousAgent: { include: { user: { select: { displayName: true } } } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);
  const actors = await resolveActors(prisma, rows.map((r) => r.requestedBy));
  const ref = (a: { id: string; agentCode: string; user: { displayName: string | null } } | null) => (a ? { id: a.id, code: a.agentCode, name: a.user.displayName } : null);
  return {
    links: rows.map((l) => ({
      id: l.id,
      investor: { id: l.investor.id, name: l.investor.fullName, rfid: l.investor.investorRfid },
      agent: ref(l.agent),
      previousAgent: ref(l.previousAgent),
      source: l.source,
      status: l.status,
      effectiveFrom: isoDay(l.effectiveFrom),
      appliedAt: l.appliedAt?.toISOString() ?? null,
      reason: l.reason,
      consent: { given: l.consentGiven, method: l.consentMethod, recordedOn: l.consentRecordedOn ? isoDay(l.consentRecordedOn) : null, note: l.consentNote, hasDocument: l.consentDocumentKey !== null },
      requestedBy: actorOf(l.requestedBy, actors),
      approvalRequestId: l.approvalRequestId,
      createdAt: l.createdAt.toISOString(),
    })),
    page: query.page,
    pageSize: query.pageSize,
    total,
  };
}
