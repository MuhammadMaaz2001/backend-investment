import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { Report, ReportFile, ReportKind, ReportSource } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { getRedis } from "../lib/redis";
import { logger } from "../lib/logger";
import { deleteObject, getPresignedGetUrl, putObject } from "../lib/s3";
import { REPORT_MAX_ROWS, REPORT_RANGE_MAX_MONTHS, REPORT_REQUESTS_PER_HOUR, S3_PRESIGN_EXPIRY_SECONDS, SYSTEM_ACTOR_ID } from "../config/constants";
import { AppError, ForbiddenError, NotFoundError, TooManyRequestsError } from "../errors/AppError";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { addDays, isoDay } from "../payouts/cadence";
import { parseMonth } from "../statements/monthly";
import { buildFiles, ReportTooLargeError } from "./files";
import { REPORT_KINDS, canReadKind, kindsReadableBy, reportKind, type ReportKindDefinition } from "./kinds";
import type { ReportPeriod } from "./types";
import { BRAND } from "../config/brand";

/**
 * Reports (Slice 7.6): asked for by an admin on demand, or made by the monthly job. A report is a snapshot: the data is read once (`data_as_of`), written
 * to files under random keys in private storage, and then never changed or deleted (triggers). Asking again makes a NEW report; the earlier ones are kept.
 * Every download is a short-lived link and is audited. The files hold investor names and RFIDs and agent codes - never an email address or a bank detail.
 * Each kind has its own roles: a viewer outside them is refused (403) asking for, listing, opening or downloading it.
 */

const MAX_ATTEMPTS = 3;
const STALE_RUNNING_MS = 30 * 60 * 1000;
const EARLIEST = new Date("2020-01-01T00:00:00.000Z");
const todayUtc = () => new Date(isoDay(new Date()) + "T00:00:00.000Z");

export interface ReportActor {
  id: string;
  roles: string[];
  ip?: string | null;
}

export interface RequestReportInput {
  kind: ReportKind;
  month?: string;
  from?: string;
  to?: string;
  asOf?: string;
}

const parseDay = (value: string, field: string): Date => {
  const d = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(d.getTime())) throw new AppError(422, "DATE_INVALID", `${field} must be a real date such as 2026-10-31.`);
  return d;
};

/** The days a request covers. 422, in plain words, for anything that does not make sense for that kind of report. */
export function resolvePeriod(def: ReportKindDefinition, input: RequestReportInput, today: Date = todayUtc()): ReportPeriod {
  const hasRange = input.from !== undefined || input.to !== undefined;
  if (def.input === "as_of") {
    if (hasRange) throw new AppError(422, "AS_OF_ONLY", `${def.title} is the state at the end of one day: give a day (asOf) or a month (the last day of it), not a from and to.`);
    if (input.asOf && input.month) throw new AppError(422, "ONE_DAY_OR_MONTH", "Give either a day or a month, not both.");
    let day: Date;
    if (input.asOf) day = parseDay(input.asOf, "asOf");
    else if (input.month) {
      const m = parseMonth(input.month);
      day = m.end.getTime() > today.getTime() ? today : m.end;
    } else throw new AppError(422, "DAY_REQUIRED", `${def.title} needs the day it is as of (asOf), or a month.`);
    if (day.getTime() > today.getTime()) throw new AppError(422, "DAY_IN_FUTURE", "That day has not come yet.");
    if (day.getTime() < EARLIEST.getTime()) throw new AppError(422, "DAY_TOO_EARLY", "That day is too far back.");
    return { start: day, end: day };
  }

  if (input.asOf) throw new AppError(422, "RANGE_ONLY", `${def.title} covers a period: give a month, or a from and to day.`);
  if (input.month && hasRange) throw new AppError(422, "MONTH_OR_RANGE", "Give either a month or a from and to day, not both.");
  if (input.month) {
    const m = parseMonth(input.month);
    if (m.start.getTime() > today.getTime()) throw new AppError(422, "MONTH_IN_FUTURE", "That month has not started yet.");
    if (m.start.getTime() < EARLIEST.getTime()) throw new AppError(422, "DAY_TOO_EARLY", "That month is too far back.");
    return { start: m.start, end: m.end };
  }
  if (!input.from || !input.to) throw new AppError(422, "PERIOD_REQUIRED", `${def.title} needs a month, or both a from and a to day.`);
  const from = parseDay(input.from, "from");
  const to = parseDay(input.to, "to");
  if (from.getTime() > to.getTime()) throw new AppError(422, "RANGE_INVALID", "The from day must be on or before the to day.");
  if (to.getTime() > today.getTime()) throw new AppError(422, "DAY_IN_FUTURE", "The to day has not come yet.");
  if (from.getTime() < EARLIEST.getTime()) throw new AppError(422, "DAY_TOO_EARLY", "That period starts too far back.");
  // The period must end before the same day a year on (a year is the longest a report covers).
  if (to.getTime() >= Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + REPORT_RANGE_MAX_MONTHS, from.getUTCDate())) {
    throw new AppError(422, "RANGE_TOO_LONG", `A report covers at most ${REPORT_RANGE_MAX_MONTHS} months. Ask for a shorter period.`);
  }
  return { start: from, end: to };
}

async function takeRequestSlot(adminId: string): Promise<void> {
  const key = `report_requests:${adminId}`;
  const redis = getRedis();
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 3600);
  if (count > REPORT_REQUESTS_PER_HOUR) throw new TooManyRequestsError("You have asked for reports too many times in the last hour. Please try again later.", await redis.ttl(key));
}

const kindSlug = (kind: string) => kind.toUpperCase().replace(/_/g, "-");

/** RP-AUM-202610-1: the kind, the month the period ends in, and a running number for that pair. */
async function newReference(db: Pick<typeof prisma, "report">, kind: ReportKind, period: ReportPeriod): Promise<string> {
  const prefix = `RP-${kindSlug(kind)}-${isoDay(period.end).slice(0, 7).replace("-", "")}-`;
  const used = await db.report.count({ where: { reference: { startsWith: prefix } } });
  return `${prefix}${used + 1}`;
}

async function createRow(def: ReportKindDefinition, period: ReportPeriod, source: ReportSource, requestedBy: string | null): Promise<Report> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await prisma.report.create({
        data: { id: randomUUID(), reference: await newReference(prisma, def.kind, period), kind: def.kind, source, periodStart: period.start, periodEnd: period.end, status: "queued", requestedBy, createdAt: new Date() },
      });
    } catch (err) {
      // Two at the same moment took the same number: take the next. (A scheduled duplicate is the caller's to handle.)
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") || source === "scheduled") throw err;
    }
  }
  throw new AppError(409, "REPORT_REFERENCE_BUSY", "Several reports were asked for at the same moment. Please try again.");
}

// ---------------------------------------------------------------- asking

export async function requestReport(actor: ReportActor, input: RequestReportInput) {
  const def = reportKind(input.kind);
  if (!def) throw new NotFoundError("Report");
  if (!canReadKind(def, actor.roles)) throw new ForbiddenError("You are not permitted to ask for this report");
  const period = resolvePeriod(def, input);
  await takeRequestSlot(actor.id);
  const row = await createRow(def, period, "on_demand", actor.id);
  await auditLog(prisma, { actor: actor.id, action: "report_requested", entity: "report", entityId: row.id, details: { kind: row.kind, from: isoDay(period.start), to: isoDay(period.end) }, ip: actor.ip ?? undefined });
  const { enqueueReportGeneration } = await import("../jobs/reports");
  await enqueueReportGeneration(row.id);
  return getReport(row.id, actor.roles);
}

/** The monthly job: one scheduled report of each monthly kind for the month just ended (a second run finds them and makes none). Returns the ids to generate. */
export async function createMonthlyReports(now: Date = new Date()): Promise<string[]> {
  const month = isoDay(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))).slice(0, 7);
  const ids: string[] = [];
  for (const def of REPORT_KINDS.filter((k) => k.monthly)) {
    const period = resolvePeriod(def, { kind: def.kind, month }, addDays(parseMonth(month).end, 1));
    const existing = await prisma.report.findFirst({ where: { kind: def.kind, periodStart: period.start, source: "scheduled" }, select: { id: true } });
    if (existing) {
      ids.push(existing.id);
      continue;
    }
    try {
      ids.push((await createRow(def, period, "scheduled", null)).id);
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
      const raced = await prisma.report.findFirst({ where: { kind: def.kind, periodStart: period.start, source: "scheduled" }, select: { id: true } });
      if (raced) ids.push(raced.id);
    }
  }
  return ids;
}

// ---------------------------------------------------------------- making

const CONTENT_TYPES = { xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pdf: "application/pdf", csv: "text/csv; charset=utf-8" } as const;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function baseNameOf(report: Report): string {
  const kind = report.kind.replace(/_/g, "-");
  const same = isoDay(report.periodStart) === isoDay(report.periodEnd);
  return `${BRAND.fileName}-${kind}-report-${same ? isoDay(report.periodEnd) : `${isoDay(report.periodStart)}-to-${isoDay(report.periodEnd)}`}-${report.reference.split("-").pop()}`;
}

/** Makes the files of a queued report. Safe to run twice: only one run claims it, and a finished report is left alone. */
export async function generateReport(reportId: string): Promise<"ready" | "failed" | "skipped" | "retry"> {
  const now = new Date();
  const claimed = await prisma.report.updateMany({
    where: { id: reportId, OR: [{ status: "queued" }, { status: "running", startedAt: { lt: new Date(now.getTime() - STALE_RUNNING_MS) } }] },
    data: { status: "running", startedAt: now, attempts: { increment: 1 } },
  });
  if (claimed.count === 0) return "skipped";
  const report = await prisma.report.findUniqueOrThrow({ where: { id: reportId } });
  const def = reportKind(report.kind)!;

  const written: string[] = [];
  try {
    const generated = await def.generate({ start: report.periodStart, end: report.periodEnd });
    const files = await buildFiles(baseNameOf(report), generated, now);
    const rows: { id: string; format: "xlsx" | "pdf" | "csv"; fileName: string; fileKey: string; contentHash: string; sizeBytes: number; rowCount: number | null }[] = [];
    for (const f of files) {
      const key = `reports/${randomBytes(24).toString("base64url")}.${f.format}`;
      await putObject(key, f.bytes, CONTENT_TYPES[f.format]);
      written.push(key);
      rows.push({ id: randomUUID(), format: f.format, fileName: f.fileName, fileKey: key, contentHash: sha256(f.bytes), sizeBytes: f.bytes.length, rowCount: f.rowCount });
    }
    const notificationIds = await prisma.$transaction(async (tx) => {
      const done = await tx.report.updateMany({ where: { id: reportId, status: "running" }, data: { status: "ready", completedAt: new Date(), dataAsOf: now, errorCode: null } });
      if (done.count === 0) throw new AppError(409, "REPORT_NOT_RUNNING", "The report was taken over by another run.");
      await tx.reportFile.createMany({ data: rows.map((r) => ({ ...r, reportId, createdAt: new Date() })) });
      await auditLog(tx, { actor: report.requestedBy ?? SYSTEM_ACTOR_ID, action: "report_generated", entity: "report", entityId: reportId, details: { kind: report.kind, files: rows.map((r) => r.format) } });
      return report.requestedBy ? (await notify(tx, { type: "reports.ready", userId: report.requestedBy, payload: { reportId } })).notificationIds : [];
    });
    await enqueueDispatch(notificationIds);
    return "ready";
  } catch (err) {
    for (const key of written) await deleteObject(key).catch(() => undefined);
    const tooLarge = err instanceof ReportTooLargeError;
    logger.error({ kind: err instanceof Error ? err.name : "unknown", report: report.kind }, "[reports] a report could not be produced");
    // Too large is final at once: another try would read the same rows.
    if (tooLarge || report.attempts >= MAX_ATTEMPTS) {
      const errorCode = tooLarge ? "REPORT_TOO_LARGE" : "REPORT_FAILED";
      const notificationIds = await prisma.$transaction(async (tx) => {
        await tx.report.updateMany({ where: { id: reportId, status: "running" }, data: { status: "failed", errorCode } });
        await auditLog(tx, { actor: report.requestedBy ?? SYSTEM_ACTOR_ID, action: "report_failed", entity: "report", entityId: reportId, details: { kind: report.kind, errorCode } });
        // The admin who asked; for a monthly report, everyone who may read that kind.
        const who = report.requestedBy ? [report.requestedBy] : await getUserIdsWithRoles([...def.roles], tx);
        return (await notifyMany(tx, { type: "reports.failed", userIds: who, payload: { reportId } })).notificationIds;
      });
      await enqueueDispatch(notificationIds);
      return "failed";
    }
    await prisma.report.updateMany({ where: { id: reportId, status: "running" }, data: { status: "queued" } });
    throw err;
  }
}

/** Reports waiting to be made, or whose run stopped: what the sweep hands back to `generate`. */
export async function findReportsToGenerate(now: Date = new Date()): Promise<string[]> {
  const rows = await prisma.report.findMany({
    where: { OR: [{ status: "queued" }, { status: "running", startedAt: { lt: new Date(now.getTime() - STALE_RUNNING_MS) } }] },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: 100,
  });
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------- reading

const ERROR_MESSAGES: Record<string, string> = {
  REPORT_FAILED: "The report could not be produced. Ask for it again; if it fails again, contact the developers.",
  REPORT_TOO_LARGE: `The report would have more than ${REPORT_MAX_ROWS.toLocaleString("en-US")} rows. Ask for a shorter period.`,
};
const errorMessage = (code: string) => ERROR_MESSAGES[code] ?? ERROR_MESSAGES.REPORT_FAILED;

async function viewsOf(rows: (Report & { files: ReportFile[] })[]) {
  const actors = await resolveActors(prisma, rows.map((r) => r.requestedBy));
  return rows.map((r) => ({
    id: r.id,
    reference: r.reference,
    kind: r.kind,
    title: reportKind(r.kind)?.title ?? r.kind,
    source: r.source,
    period: { start: isoDay(r.periodStart), end: isoDay(r.periodEnd) },
    status: r.status,
    requestedBy: actorOf(r.requestedBy, actors),
    createdAt: r.createdAt.toISOString(),
    completedAt: r.completedAt?.toISOString() ?? null,
    dataAsOf: r.dataAsOf?.toISOString() ?? null,
    error: r.errorCode ? { code: r.errorCode, message: errorMessage(r.errorCode) } : null,
    files: r.files
      .sort((a, b) => a.format.localeCompare(b.format))
      .map((f) => ({ id: f.id, format: f.format, fileName: f.fileName, sizeBytes: Number(f.sizeBytes), rowCount: f.rowCount, createdAt: f.createdAt.toISOString() })),
  }));
}

export async function getReport(id: string, roles: readonly string[]) {
  const row = await prisma.report.findUnique({ where: { id }, include: { files: true } });
  if (!row) throw new NotFoundError("Report");
  const def = reportKind(row.kind);
  if (!def || !canReadKind(def, roles)) throw new ForbiddenError("You are not permitted to open this report");
  return { report: (await viewsOf([row]))[0] };
}

export interface ListReportsQuery {
  kind?: ReportKind;
  month?: string;
  source?: ReportSource;
  status?: Report["status"];
  page: number;
  pageSize: number;
}

/** Only the kinds the viewer may read; asking for another kind by name is 403. */
export async function listReports(query: ListReportsQuery, roles: readonly string[]) {
  const readable = kindsReadableBy(roles);
  if (query.kind && !readable.includes(query.kind)) throw new ForbiddenError("You are not permitted to see this kind of report");
  const month = query.month ? parseMonth(query.month) : null;
  const where: Prisma.ReportWhereInput = {
    kind: query.kind ? query.kind : { in: readable },
    ...(query.source ? { source: query.source } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(month ? { periodEnd: { gte: month.start, lte: month.end } } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.report.count({ where }),
    prisma.report.findMany({ where, include: { files: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  return { reports: await viewsOf(rows), page: query.page, pageSize: query.pageSize, total };
}

export function listKinds(roles: string[]) {
  return {
    kinds: REPORT_KINDS.filter((k) => canReadKind(k, roles)).map((k) => ({ kind: k.kind, title: k.title, description: k.description, input: k.input, formats: k.formats, monthly: k.monthly })),
  };
}

/** A short-lived link to one stored file. Each open is audited (the report and file, never a name or a figure). */
export async function downloadReportFile(actor: ReportActor, reportId: string, fileId: string) {
  const file = await prisma.reportFile.findFirst({ where: { id: fileId, reportId, report: { status: "ready" } }, include: { report: { select: { kind: true } } } });
  if (!file) throw new NotFoundError("Report file");
  const def = reportKind(file.report.kind);
  if (!def || !canReadKind(def, actor.roles)) throw new ForbiddenError("You are not permitted to open this report");
  const url = await getPresignedGetUrl(file.fileKey, S3_PRESIGN_EXPIRY_SECONDS, { filename: file.fileName, contentType: CONTENT_TYPES[file.format] });
  await auditLog(prisma, { actor: actor.id, action: "report_downloaded", entity: "report", entityId: reportId, details: { fileId, format: file.format }, ip: actor.ip ?? undefined });
  return { url, filename: file.fileName, format: file.format, expiresInSeconds: S3_PRESIGN_EXPIRY_SECONDS };
}
