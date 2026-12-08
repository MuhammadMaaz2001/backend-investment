import { prisma } from "../../lib/prisma";
import { resolveActors } from "../../lib/actors";
import { addDays, isoDay } from "../../payouts/cadence";
import { redactDetails } from "../../auditLogs/redact";
import { assertRowCount } from "../files";
import { yesNo } from "../labels";
import type { GeneratedReport, ReportPeriod } from "../types";

/**
 * Audit log export (admin and super admin, on demand only): every entry written in the period, oldest first, with its details masked exactly as the
 * audit log viewer shows them (auditLogs/redact.ts), and counts by action and by actor. An actor is named by id and the name they were given, never
 * by email. A details text longer than an Excel cell is cut there with a marker and is whole in the CSV (reports/files.ts).
 */

export async function generateAuditLogExport(period: ReportPeriod): Promise<GeneratedReport> {
  const where = { createdAt: { gte: period.start, lt: addDays(period.end, 1) } };
  assertRowCount(await prisma.auditLog.count({ where }));
  const entries = await prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const actors = await resolveActors(prisma, entries.map((e) => e.actor));
  const nameOf = (id: string | null) => (id ? (actors.get(id)?.name ?? "") : "");

  const byAction = new Map<string, number>();
  const byActor = new Map<string, number>();
  for (const e of entries) {
    byAction.set(e.action, (byAction.get(e.action) ?? 0) + 1);
    byActor.set(e.actor ?? "", (byActor.get(e.actor ?? "") ?? 0) + 1);
  }

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 60 },
          { header: "Count", key: "count", kind: "int" },
        ],
        rows: [
          { measure: `Entries written ${isoDay(period.start)} to ${isoDay(period.end)} (UTC)`, count: entries.length },
          { measure: "Different actions", count: byAction.size },
          { measure: "Different actors", count: byActor.size },
        ],
      },
      {
        name: "By action",
        columns: [
          { header: "Action", key: "action", kind: "text", width: 40 },
          { header: "Entries", key: "count", kind: "int" },
        ],
        rows: [...byAction].sort(([a], [b]) => a.localeCompare(b)).map(([action, count]) => ({ action, count })),
      },
      {
        name: "By actor",
        columns: [
          { header: "Actor", key: "actorId", kind: "text", width: 38 },
          { header: "Name", key: "name", kind: "text", width: 28 },
          { header: "Entries", key: "count", kind: "int" },
        ],
        rows: [...byActor].sort(([, a], [, b]) => b - a).map(([actorId, count]) => ({ actorId, name: nameOf(actorId || null), count })),
      },
      {
        name: "Entries",
        detail: true,
        columns: [
          { header: "Time", key: "time", kind: "datetime" },
          { header: "Entry", key: "id", kind: "text", width: 38 },
          { header: "Actor", key: "actorId", kind: "text", width: 38 },
          { header: "Actor name", key: "actorName", kind: "text", width: 24 },
          { header: "Action", key: "action", kind: "text", width: 30 },
          { header: "Entity", key: "entity", kind: "text", width: 20 },
          { header: "Entity id", key: "entityId", kind: "text", width: 38 },
          { header: "IP", key: "ip", kind: "text", width: 16 },
          { header: "Details", key: "details", kind: "text", width: 80 },
          { header: "Details masked", key: "masked", kind: "text", width: 10 },
        ],
        rows: entries.map((e) => {
          const { value, masked } = redactDetails(e.details);
          return {
            time: e.createdAt,
            id: e.id,
            actorId: e.actor ?? "",
            actorName: nameOf(e.actor),
            action: e.action,
            entity: e.entity,
            entityId: e.entityId ?? "",
            ip: e.ip ?? "",
            details: value === null ? "" : typeof value === "string" ? value : JSON.stringify(value),
            masked: yesNo(masked),
          };
        }),
      },
    ],
  };
}
