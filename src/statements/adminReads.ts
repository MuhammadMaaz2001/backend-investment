import type { Prisma } from "../generated/prisma/client";
import type { StatementBatch } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { actorOf, resolveActors } from "../lib/actors";
import { isoDay } from "../payouts/cadence";
import { itemErrorMessage, settleRejectedBatches } from "./batches";
import { statementWindowNumbers } from "./windows";
import type { ListBatchItemsQuery, ListBatchesQuery } from "./adminSchema";

type BatchRow = StatementBatch & { follows: { id: string; reference: string } | null };
const withFollows = { follows: { select: { id: true, reference: true } } } as const;

async function viewsOf(rows: BatchRow[]) {
  const actors = await resolveActors(prisma, rows.map((r) => r.builtBy));
  const ids = rows.map((r) => r.id);
  const grouped = await prisma.statementBatchItem.groupBy({ by: ["batchId", "status"], where: { batchId: { in: ids } }, _count: { _all: true } });
  const told = await prisma.statementBatchItem.groupBy({ by: ["batchId"], where: { batchId: { in: ids }, status: "generated", notifiedAt: { not: null } }, _count: { _all: true } });
  const n = (batchId: string, status: string) => grouped.find((g) => g.batchId === batchId && g.status === status)?._count._all ?? 0;
  return rows.map((b) => {
    const counts = { generated: n(b.id, "generated"), failed: n(b.id, "failed"), excluded: n(b.id, "excluded") };
    return {
      id: b.id,
      reference: b.reference,
      kind: b.kind,
      series: b.series,
      month: isoDay(b.periodStart).slice(0, 7),
      periodStart: isoDay(b.periodStart),
      periodEnd: isoDay(b.periodEnd),
      sequence: b.sequence,
      status: b.status,
      stillBuilding: b.status === "building" && b.builtAt === null,
      generation: b.generation,
      counts,
      followsBatch: b.follows,
      approvalRequestId: b.approvalRequestId,
      builtBy: actorOf(b.builtBy, actors),
      createdAt: b.createdAt.toISOString(),
      builtAt: b.builtAt?.toISOString() ?? null,
      publishedAt: b.publishedAt?.toISOString() ?? null,
      announced: b.status === "approved" ? { told: told.find((t) => t.batchId === b.id)?._count._all ?? 0, total: counts.generated } : null,
    };
  });
}

export async function getBatchView(id: string) {
  const row = await prisma.statementBatch.findUnique({ where: { id }, include: withFollows });
  if (!row) throw new NotFoundError("Statement batch");
  return (await viewsOf([row]))[0];
}

/** The batch list's filter: the dashboard counts with this same one, so its number is the length of the list it links to. */
export function batchListWhere(query: Pick<ListBatchesQuery, "status" | "kind" | "month"> & Partial<Pick<ListBatchesQuery, "series" | "week">>): Prisma.StatementBatchWhereInput {
  return {
    AND: [
      query.status ? { status: query.status } : {},
      query.kind ? { kind: query.kind } : {},
      query.series ? { series: query.series } : {},
      query.month ? { series: "monthly" as const, periodStart: new Date(`${query.month}-01T00:00:00.000Z`) } : {},
      query.week ? { series: "periodic" as const, periodStart: new Date(`${query.week}T00:00:00.000Z`) } : {},
    ],
  };
}

/** How many batches the list would show (a rejection is settled first, as the list does, so a rejected batch is never counted as waiting). */
export async function countBatches(query: Parameters<typeof batchListWhere>[0]): Promise<number> {
  await settleRejectedBatches();
  return prisma.statementBatch.count({ where: batchListWhere(query) });
}

export async function listBatches(query: ListBatchesQuery) {
  await settleRejectedBatches();
  const where = batchListWhere(query);
  const [total, rows] = await Promise.all([
    prisma.statementBatch.count({ where }),
    prisma.statementBatch.findMany({ where, include: withFollows, orderBy: [{ periodStart: "desc" }, { sequence: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  return { batches: await viewsOf(rows), page: query.page, pageSize: query.pageSize, total };
}

export async function getBatch(id: string) {
  await settleRejectedBatches();
  return { batch: await getBatchView(id) };
}

export async function listItems(batchId: string, query: ListBatchItemsQuery) {
  if (!(await prisma.statementBatch.findUnique({ where: { id: batchId }, select: { id: true } }))) throw new NotFoundError("Statement batch");
  const where: Prisma.StatementBatchItemWhereInput = {
    batchId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.search
      ? {
          OR: [
            { investor: { OR: [{ fullName: { contains: query.search, mode: "insensitive" } }, { investorRfid: { contains: query.search.toUpperCase() } }] } },
            { investment: { internalRef: { contains: query.search.toUpperCase() } } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.statementBatchItem.count({ where }),
    prisma.statementBatchItem.findMany({
      where,
      include: { investor: { select: { id: true, fullName: true, investorRfid: true } }, investment: { select: { id: true, internalRef: true, startDate: true } }, statement: { select: { id: true, version: true } } },
      orderBy: [{ status: "desc" }, { investor: { fullName: "asc" } }, { periodStart: "asc" }, { id: "asc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);
  const actors = await resolveActors(prisma, rows.map((r) => r.excludedBy));
  return {
    items: rows.map((i) => ({
      id: i.id,
      investor: { id: i.investor.id, name: i.investor.fullName, rfid: i.investor.investorRfid },
      investment: i.investment ? { id: i.investment.id, internalRef: i.investment.internalRef } : null,
      statementKind: i.statementKind === "quarterly" || i.statementKind === "annual" ? i.statementKind : null,
      periodStart: i.periodStart ? isoDay(i.periodStart) : null,
      periodEnd: i.periodEnd ? isoDay(i.periodEnd) : null,
      ...statementWindowNumbers({ kind: i.statementKind, periodStart: i.periodStart }, i.investment?.startDate),
      status: i.status,
      statement: i.statement ? { id: i.statement.id, version: i.statement.version } : null,
      error: i.errorCode ? { code: i.errorCode, message: itemErrorMessage(i.errorCode)! } : null,
      excluded: i.excludedReason ? { reason: i.excludedReason, by: actorOf(i.excludedBy, actors) } : null,
      correction: i.supersedesStatementId && i.correctionReason ? { replacesStatementId: i.supersedesStatementId, reason: i.correctionReason } : null,
      notifiedAt: i.notifiedAt?.toISOString() ?? null,
    })),
    page: query.page,
    pageSize: query.pageSize,
    total,
  };
}
