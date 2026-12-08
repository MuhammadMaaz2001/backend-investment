import { z } from "zod";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { REPORT_KIND_VALUES } from "./kinds";

// Admin-facing endpoints for reports (/admin/reports).

const pagination = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM");

export const reportIdParamSchema = z.object({ id: z.string().uuid() });
export const reportFileParamSchema = z.object({ id: z.string().uuid(), fileId: z.string().uuid() });

export const listReportsQuerySchema = z.object({
  kind: optionalString(z.enum(REPORT_KIND_VALUES)),
  month: optionalString(month.meta({ description: "Reports whose period ends in this month." })),
  source: optionalString(z.enum(["scheduled", "on_demand"])),
  status: optionalString(z.enum(["queued", "running", "ready", "failed"])),
  ...pagination,
});

export const requestReportSchema = z.strictObject({
  kind: z.enum(REPORT_KIND_VALUES),
  month: month.optional().meta({ description: "A whole month. For a report as of one day (`input: as_of`, such as the AUM and investor reports), the last day of it (or today for the month still running)." }),
  from: day.optional().meta({ description: "With `to`: a period of at most 12 months, ending today or earlier. Only for a report that covers a period (`input: range`)." }),
  to: day.optional(),
  asOf: day.optional().meta({ description: "Only for a report as of one day (`input: as_of`): the day (today or earlier)." }),
});

const file = z.object({ id: z.string().uuid(), format: z.enum(["pdf", "xlsx", "csv"]), fileName: z.string(), sizeBytes: z.number().int(), rowCount: z.number().int().nullable(), createdAt: z.string().datetime() });

export const reportEntity = z
  .object({
    id: z.string().uuid(),
    reference: z.string(),
    kind: z.enum(REPORT_KIND_VALUES),
    title: z.string(),
    source: z.enum(["scheduled", "on_demand"]),
    period: z.object({ start: z.string(), end: z.string() }),
    status: z.enum(["queued", "running", "ready", "failed"]),
    requestedBy: actorEntity.nullable().meta({ description: "Null for a report the monthly job made." }),
    createdAt: z.string().datetime(),
    completedAt: z.string().datetime().nullable(),
    dataAsOf: z.string().datetime().nullable().meta({ description: "The moment the data was read. A report is a snapshot: asking again makes a new one." }),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
    files: z.array(file),
  })
  .meta({ id: "Report" });

export const reportKindEntity = z.object({ kind: z.enum(REPORT_KIND_VALUES), title: z.string(), description: z.string(), input: z.enum(["as_of", "range"]), formats: z.array(z.enum(["pdf", "xlsx", "csv"])), monthly: z.boolean().meta({ description: "True when the monthly job also makes this report for the month just ended; false for the ledger and audit log exports, which are made on demand only." }) });
