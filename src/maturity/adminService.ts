import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { ConflictError, NotFoundError } from "../errors/AppError";
import { enqueueDispatch, notify } from "../notifications/service";
import { utcDay } from "./dates";
import { maturityKindOf } from "./kind";
import { getSettlementForInvestment, previewSettlement, settleRejectedSettlements } from "./settlement";
import { getLatestAdminRequestFor } from "./reinvestment";
import { LIVE_WITHDRAWAL_STATUSES, settlementBalance } from "../withdrawals/availability";
import { optionOf } from "./service";
import type { ListMaturityQuery } from "./adminSchema";

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

type State = "upcoming" | "awaiting_settlement" | "settling" | "awaiting_profit_period" | "settled";

/**
 * The `where` of the maturity list. The dashboard's work-queue counts are built from this same function, so a count is always the size
 * of the list its link opens. A settlement that was rejected or cancelled does not count: the investment is awaiting settlement again.
 */
export function buildMaturityWhere(query: Pick<ListMaturityQuery, "state" | "withinDays" | "noticeSent">, today: Date): Prisma.InvestmentWhereInput {
  const live = ["pending_approval", "settled"] as const;
  const byState: Record<ListMaturityQuery["state"], Prisma.InvestmentWhereInput> = {
    upcoming: { status: "active", maturityDate: { not: null } },
    awaiting_settlement: { status: "matured", settlements: { none: { status: { in: [...live] } } } },
    // An early exit's settlement stays pending_approval after its approval until its last profit period is in; only an early exit has an original maturity date.
    settling: { status: "matured", originalMaturityDate: null, settlements: { some: { status: "pending_approval" } } },
    awaiting_profit_period: { status: "matured", originalMaturityDate: { not: null }, settlements: { some: { status: "pending_approval" } } },
    settled: { status: "matured", settlements: { some: { status: "settled" } } },
    all: { OR: [{ status: "active", maturityDate: { not: null } }, { status: "matured" }] },
  };
  const and: Prisma.InvestmentWhereInput[] = [byState[query.state]];
  if (query.withinDays !== undefined) and.push({ maturityDate: { lte: new Date(today.getTime() + query.withinDays * DAY_MS) } });
  if (query.noticeSent === "true") and.push({ maturityNoticeSentAt: { not: null } });
  if (query.noticeSent === "false") and.push({ maturityNoticeSentAt: null });
  return { AND: and };
}

export async function countMaturity(query: Pick<ListMaturityQuery, "state" | "withinDays" | "noticeSent">, now: Date = new Date()): Promise<number> {
  await settleRejectedSettlements();
  return prisma.investment.count({ where: buildMaturityWhere(query, utcDay(now)) });
}

const ROW_INCLUDE = {
  investor: { select: { id: true, fullName: true, investorRfid: true } },
  package: { select: { id: true, name: true } },
  settlements: { where: { status: { in: ["pending_approval", "settled"] } }, select: { id: true, status: true }, take: 1 },
  maturityRequests: { where: { status: { in: ["requested", "plan_confirmed", "reinvestment_committed"] } }, select: { id: true, status: true, requestedPackageId: true, requestedReinvestAmount: true }, take: 1 },
} satisfies Prisma.InvestmentInclude;

export async function listMaturing(query: ListMaturityQuery, now: Date = new Date()) {
  await settleRejectedSettlements();
  const today = utcDay(now);
  const where = buildMaturityWhere(query, today);
  const [total, rows] = await Promise.all([
    prisma.investment.count({ where }),
    prisma.investment.findMany({ where, include: ROW_INCLUDE, orderBy: [{ maturityDate: "asc" }, { id: "asc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  return { investments: rows.map((r) => rowView(r, today)), total, page: query.page, pageSize: query.pageSize };
}

type Row = Prisma.InvestmentGetPayload<{ include: typeof ROW_INCLUDE }>;

function rowView(r: Row, today: Date) {
  const settlement = r.settlements[0] ?? null;
  const state: State = r.status === "active" ? "upcoming" : !settlement ? "awaiting_settlement" : settlement.status === "settled" ? "settled" : r.originalMaturityDate ? "awaiting_profit_period" : "settling";
  return {
    id: r.id,
    internalRef: r.internalRef,
    status: r.status as "active" | "matured",
    state,
    maturityKind: maturityKindOf(r),
    investor: { id: r.investor.id, fullName: r.investor.fullName, rfid: r.investor.investorRfid },
    package: r.package,
    principal: r.principal.toFixed(2),
    startDate: r.startDate ? isoDay(r.startDate) : null,
    maturityDate: isoDay(r.maturityDate!),
    daysToMaturity: Math.round((r.maturityDate!.getTime() - today.getTime()) / DAY_MS),
    noticeSentAt: r.maturityNoticeSentAt?.toISOString() ?? null,
    alertRaisedAt: r.maturityAlertSentAt?.toISOString() ?? null,
    settlement: settlement ? { id: settlement.id, status: settlement.status as "pending_approval" | "settled" } : null,
    request: r.maturityRequests[0] ? { id: r.maturityRequests[0].id, status: r.maturityRequests[0].status as "requested" | "plan_confirmed" | "reinvestment_committed", option: optionOf(r.maturityRequests[0]) } : null,
  };
}

/**
 * Everything the maturity panel shows about ONE investment, in one read (the same row the list shows, plus): what settling it would do and
 * what stands in the way (`preview`, with its `blockers`), the live settlement, the investor's latest request with the terms an admin confirmed
 * (`request.plan`), what is left of the amount due, the live withdrawal and the latest early exit. Only a running or matured investment has
 * a maturity: anything else is a 404. Reads only.
 */
export async function getMaturityDetail(investmentId: string, now: Date = new Date()) {
  await settleRejectedSettlements();
  const row = await prisma.investment.findFirst({ where: { id: investmentId, status: { in: ["active", "matured"] }, maturityDate: { not: null } }, include: ROW_INCLUDE });
  if (!row) throw new NotFoundError("Investment");

  const [preview, settlement, request, withdrawal, earlyExit] = await Promise.all([
    previewSettlement(investmentId),
    getSettlementForInvestment(investmentId),
    getLatestAdminRequestFor(investmentId),
    prisma.withdrawal.findFirst({ where: { investmentId, status: { in: [...LIVE_WITHDRAWAL_STATUSES] } }, orderBy: { createdAt: "desc" }, select: { id: true, status: true, amount: true } }),
    prisma.earlyExitRequest.findFirst({ where: { investmentId }, orderBy: { createdAt: "desc" }, select: { id: true, status: true } }),
  ]);
  const settled = settlement && settlement.status === "settled" ? settlement : null;
  const balance = settled ? await settlementBalance(prisma, { id: settled.id, investmentId, amountDue: new Prisma.Decimal(settled.amountDue) }) : null;
  return {
    investment: rowView(row, utcDay(now)),
    preview,
    settlement,
    request,
    balance: balance ? { amountDue: balance.due.toFixed(2), withdrawn: balance.withdrawn.toFixed(2), reinvestmentReserved: balance.reinvest.toFixed(2), remaining: balance.remaining.toFixed(2) } : null,
    withdrawal: withdrawal ? { id: withdrawal.id, status: withdrawal.status, amount: withdrawal.amount.toFixed(2) } : null,
    earlyExit: earlyExit ? { id: earlyExit.id, status: earlyExit.status } : null,
  };
}

/**
 * An admin sends the investor their maturity notice (in the app; `investor.maturity_notice`, which names the investment and nothing
 * else). Exactly once: the investment's row is locked, and a repeat is a 200 that sends nothing and returns the original time. Only an
 * active or matured investment has a maturity to be told about.
 */
export async function sendMaturityNotice(actor: AuditContext, investmentId: string) {
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
    const investment = await tx.investment.findUnique({ where: { id: investmentId }, select: { id: true, status: true, maturityNoticeSentAt: true, investor: { select: { userId: true } } } });
    if (!investment) throw new NotFoundError("Investment");
    if (investment.status !== "active" && investment.status !== "matured") {
      throw new ConflictError("Only an investment that is running, or has matured, has a maturity notice to send.");
    }
    if (investment.maturityNoticeSentAt) return { sentAt: investment.maturityNoticeSentAt, alreadySent: true, notificationIds: [] as string[] };

    const sentAt = new Date();
    await tx.investment.update({ where: { id: investmentId }, data: { maturityNoticeSentAt: sentAt, maturityNoticeSentBy: actor.actorId } });
    await auditLog(tx, { actor: actor.actorId, action: "maturity_notice_sent", entity: "investment", entityId: investmentId, details: {}, ip: actor.ip });
    const { notificationIds } = await notify(tx, { type: "investor.maturity_notice", userId: investment.investor.userId, payload: { investmentId } });
    return { sentAt, alreadySent: false, notificationIds };
  });
  await enqueueDispatch(outcome.notificationIds);
  return { investmentId, noticeSentAt: outcome.sentAt.toISOString(), alreadySent: outcome.alreadySent };
}
