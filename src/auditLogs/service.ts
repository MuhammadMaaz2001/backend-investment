import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors, type ActorRef } from "../lib/actors";
import { NotFoundError } from "../errors/AppError";
import { AUDIT_LOG_EXPORT_MAX_ROWS } from "../config/constants";
import { AUDIT_ACTIONS } from "./actions";
import { redactDetails } from "./redact";
import { timeWindow, type AuditLogFilters, type ListAuditLogsQuery } from "./schema";

/**
 * Reading the audit log (admin and super admin). Read-only: the table is append-only and nothing here writes to it except the one entry
 * that records an export. Details are always passed through `redactDetails` on the way out.
 */

type Row = Prisma.AuditLogGetPayload<object>;

function whereOf(filters: AuditLogFilters): Prisma.AuditLogWhereInput {
  const { gte, lt } = timeWindow(filters);
  return {
    ...(filters.actorId ? { actor: filters.actorId } : {}),
    ...(filters.action ? { action: filters.action } : {}),
    ...(filters.entity ? { entity: filters.entity } : {}),
    ...(filters.entityId ? { entityId: filters.entityId } : {}),
    ...(gte || lt ? { createdAt: { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } } : {}),
  };
}

// Newest first; the id breaks a tie so a page boundary never repeats or skips a row written in the same millisecond.
const NEWEST_FIRST: Prisma.AuditLogOrderByWithRelationInput[] = [{ createdAt: "desc" }, { id: "desc" }];

function baseOf(row: Row, actors: Map<string, ActorRef>) {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    actor: actorOf(row.actor, actors),
    action: row.action,
    entity: row.entity,
    entityId: row.entityId,
    ip: row.ip,
  };
}

export async function listAuditLogs(query: ListAuditLogsQuery) {
  const where = whereOf(query);
  const [total, rows] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({ where, orderBy: NEWEST_FIRST, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  const actors = await resolveActors(prisma, rows.map((r) => r.actor));
  return {
    entries: rows.map((row) => ({ ...baseOf(row, actors), hasDetails: row.details !== null && row.details !== "" })),
    total,
    page: query.page,
    pageSize: query.pageSize,
    exportLimit: AUDIT_LOG_EXPORT_MAX_ROWS,
  };
}

/** The known action names, from the code (auditLogs/actions.ts), sorted. Never read from the table. */
export function listAuditActions() {
  return { actions: [...AUDIT_ACTIONS].sort() };
}

export async function getAuditLog(id: string) {
  const row = await prisma.auditLog.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("Audit entry not found");
  const actors = await resolveActors(prisma, [row.actor]);
  const { value, masked } = redactDetails(row.details);
  return { entry: { ...baseOf(row, actors), details: value, detailsMasked: masked } };
}

// ---------- Export ----------

const CSV_COLUMNS = ["id", "time", "actor_id", "actor_name", "actor_email", "action", "entity", "entity_id", "ip", "details"] as const;

/**
 * One CSV field. Always quoted; a value a spreadsheet would read as a formula (starts with = + - @ or a tab/return) gets a leading
 * apostrophe so opening the file in Excel never runs anything an attacker managed to get into a log field (a user agent, a name).
 */
export function csvField(value: string | null | undefined): string {
  let text = value ?? "";
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export interface AuditLogExport {
  csv: string;
  rowCount: number;
  totalMatching: number;
  limit: number;
  truncated: boolean;
}

/**
 * The newest `AUDIT_LOG_EXPORT_MAX_ROWS` entries matching the filters as CSV, details masked exactly as the detail endpoint shows them.
 * The export is itself recorded (who, which filters, how many rows - never the content), before it is handed back.
 */
export async function exportAuditLogs(ctx: AuditContext, filters: AuditLogFilters): Promise<AuditLogExport> {
  const where = whereOf(filters);
  const [totalMatching, rows] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({ where, orderBy: NEWEST_FIRST, take: AUDIT_LOG_EXPORT_MAX_ROWS }),
  ]);
  const actors = await resolveActors(prisma, rows.map((r) => r.actor));
  const lines = [CSV_COLUMNS.map((c) => csvField(c)).join(",")];
  for (const row of rows) {
    const actor = actorOf(row.actor, actors);
    const { value } = redactDetails(row.details);
    lines.push(
      [
        row.id,
        row.createdAt.toISOString(),
        actor?.id ?? null,
        actor?.name ?? null,
        actor?.email ?? null,
        row.action,
        row.entity,
        row.entityId,
        row.ip,
        value === null ? null : typeof value === "string" ? value : JSON.stringify(value),
      ]
        .map(csvField)
        .join(","),
    );
  }
  const truncated = totalMatching > rows.length;
  await auditLog(prisma, {
    actor: ctx.actorId,
    action: "audit_log_exported",
    entity: "audit_log",
    ip: ctx.ip,
    details: { filters, rowCount: rows.length, totalMatching, truncated },
  });
  // A leading byte-order mark so Excel reads the file as UTF-8 (names with accents).
  return { csv: `﻿${lines.join("\r\n")}\r\n`, rowCount: rows.length, totalMatching, limit: AUDIT_LOG_EXPORT_MAX_ROWS, truncated };
}
