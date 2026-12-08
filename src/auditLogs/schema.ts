import { z } from "zod";
import { AUDIT_LOG_EXPORT_MAX_ROWS } from "../config/constants";
import { actorEntity } from "../lib/actors";
import { optionalString } from "../lib/zod";

// The audit log viewer (admin and super admin). The log is append-only and has no write endpoint.

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A day (YYYY-MM-DD, UTC) or a full ISO 8601 time with its zone. */
const momentSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((v) => (DATE_ONLY.test(v) ? true : /(Z|[+-]\d{2}:?\d{2})$/.test(v)) && !Number.isNaN(Date.parse(v)), "Use a date (2026-10-14) or a full time with its zone (2026-10-14T09:30:00Z)");

const filterFields = {
  actorId: optionalString(z.string().uuid()).meta({ description: "Only entries made by this user." }),
  action: optionalString(z.string().trim().min(1).max(100)).meta({ description: "Exactly this action name, e.g. `login_failed`." }),
  entity: optionalString(z.string().trim().min(1).max(100)).meta({ description: "Exactly this entity type, e.g. `investment`." }),
  entityId: optionalString(z.string().uuid()).meta({ description: "Only entries about this record." }),
  from: optionalString(momentSchema).meta({ description: "Entries at or after this time. A bare date means the start of that UTC day." }),
  to: optionalString(momentSchema).meta({ description: "Entries at or before this time. A bare date means the end of that UTC day." }),
};

/** The time window a filter asks for: `gte` inclusive, `lt` exclusive (a bare `to` date covers its whole UTC day). */
export function timeWindow(filters: { from?: string; to?: string }): { gte?: Date; lt?: Date } {
  const window: { gte?: Date; lt?: Date } = {};
  if (filters.from) window.gte = new Date(Date.parse(filters.from));
  if (filters.to) window.lt = new Date(Date.parse(filters.to) + (DATE_ONLY.test(filters.to) ? 24 * 60 * 60 * 1000 : 1));
  return window;
}

const rangeIsOrdered = (q: { from?: string; to?: string }) => {
  const { gte, lt } = timeWindow(q);
  return !gte || !lt || gte < lt;
};
const RANGE_MESSAGE = { message: "`from` must not be after `to`", path: ["from"] };

export const listAuditLogsQuerySchema = z
  .object({
    ...filterFields,
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
  })
  .refine(rangeIsOrdered, RANGE_MESSAGE);
export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;

export const exportAuditLogsQuerySchema = z.object(filterFields).refine(rangeIsOrdered, RANGE_MESSAGE);
export type AuditLogFilters = z.infer<typeof exportAuditLogsQuerySchema>;

export const auditLogIdParamsSchema = z.object({ id: z.string().uuid() });

// ---------- Response shapes ----------

const entryBase = {
  id: z.string().uuid(),
  createdAt: z.string().meta({ description: "ISO 8601, UTC." }),
  actor: actorEntity.nullable().meta({ description: "Who did it. Null for an event with no signed-in user (a failed sign-in for an address that has no account)." }),
  action: z.string(),
  entity: z.string(),
  entityId: z.string().uuid().nullable(),
  ip: z.string().nullable(),
};

export const auditLogRowEntity = z
  .object({ ...entryBase, hasDetails: z.boolean().meta({ description: "Whether the entry stored details; read them with the detail endpoint." }) })
  .meta({ id: "AuditLogRow" });

export const listAuditLogsResponseSchema = z.object({
  entries: z.array(auditLogRowEntity).meta({ description: "Newest first." }),
  total: z.number().int().meta({ description: "Entries matching the filters." }),
  page: z.number().int(),
  pageSize: z.number().int(),
  exportLimit: z.number().int().meta({ description: `An export of these filters holds at most this many rows (${AUDIT_LOG_EXPORT_MAX_ROWS}), the newest. Compare with \`total\` to warn before exporting.` }),
});

export const listAuditActionsResponseSchema = z.object({
  actions: z.array(z.string()).meta({ description: "Every action name the application writes to the audit log, sorted: the values `action` filters on. Taken from the code, so an action that has not happened yet is listed too." }),
});

export const auditLogDetailEntity = z
  .object({
    ...entryBase,
    details: z.unknown().nullable().meta({ description: "What the entry stored, parsed. Secrets are hidden and account or identity numbers show only their last four characters. Null when none was stored." }),
    detailsMasked: z.boolean().meta({ description: "True when something in `details` was hidden, masked or shortened, so it is not exactly what is stored." }),
  })
  .meta({ id: "AuditLogDetail" });
export const auditLogDetailResponseSchema = z.object({ entry: auditLogDetailEntity });
