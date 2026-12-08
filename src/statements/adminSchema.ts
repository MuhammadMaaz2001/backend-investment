import { z } from "zod";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { STATEMENT_CORRECTION_MAX } from "../config/constants";

// Admin-facing endpoints for batches of statements (/admin/statement-batches): monthly ones, and the weekly batches of quarterly and annual statements.
// Nothing here is investor-facing: an investor sees a statement only in their documents (portfolio/documents.ts), and only once its batch is approved.

const pagination = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };
const reason = z.string().trim().min(5, "Say why (at least a few words)").max(1000);

export const BATCH_KINDS = ["monthly", "follow_up", "correction", "periodic"] as const;
export const BATCH_SERIES = ["monthly", "periodic"] as const;
const mondayDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD, the date of the week's Monday");
export const BATCH_STATUSES = ["building", "pending_approval", "rejected", "approved", "discarded"] as const;
export const ITEM_STATUSES = ["generated", "failed", "excluded"] as const;

export const batchIdParamSchema = z.object({ id: z.string().uuid() });
export const batchItemParamSchema = z.object({ id: z.string().uuid(), itemId: z.string().uuid() });

export const listBatchesQuerySchema = z.object({
  status: optionalString(z.enum(BATCH_STATUSES)),
  kind: optionalString(z.enum(BATCH_KINDS)),
  series: optionalString(z.enum(BATCH_SERIES)),
  month: optionalString(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM").meta({ description: "A month's monthly-series batches." })),
  week: optionalString(mondayDate.meta({ description: "A week's batches of quarterly and annual statements, by the date of its Monday." })),
  ...pagination,
});
export type ListBatchesQuery = z.infer<typeof listBatchesQuerySchema>;

export const listBatchItemsQuerySchema = z.object({
  status: optionalString(z.enum(ITEM_STATUSES)),
  search: optionalString(z.string().trim().max(100).meta({ description: "Part of the investor's name, their RFID, or an investment reference." })),
  ...pagination,
});
export type ListBatchItemsQuery = z.infer<typeof listBatchItemsQuerySchema>;

export const buildBatchSchema = z.union([
  z.strictObject({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM, for example 2026-10").meta({ description: "A finished month: its monthly statements." }) }),
  z.strictObject({ week: mondayDate.meta({ description: "A finished week, by the date of its Monday: the quarterly and annual statements whose window ended in it." }) }),
]);
const itemOrInvestor = {
  investorId: z.string().uuid().optional().meta({ description: "An investor's statement in a MONTHLY batch (where they have one)." }),
  itemId: z.string().uuid().optional().meta({ description: "The statement itself (an item of the batch); required in a batch of quarterly and annual statements." }),
};
export const regenerateBatchSchema = z
  .strictObject(itemOrInvestor)
  .refine((b) => !(b.investorId && b.itemId), { message: "Name the investor or the item, not both" })
  .meta({ description: "Name one statement (by item, or by investor in a monthly batch) to make it again now; name none to regenerate the whole monthly or weekly batch." });
export const excludeInvestorSchema = z
  .strictObject({ ...itemOrInvestor, reason })
  .refine((b) => Boolean(b.investorId) !== Boolean(b.itemId), { message: "Name either the investor or the item" });
export const correctionsSchema = z.strictObject({
  corrections: z
    .array(z.strictObject({ statementId: z.string().uuid(), reason: reason.meta({ description: "Kept internally; never printed on the statement or sent to the investor." }) }))
    .min(1)
    .max(STATEMENT_CORRECTION_MAX),
});
export type CorrectionsInput = z.infer<typeof correctionsSchema>;

// --- response shapes (openapi/statementsPaths.ts) ---

const counts = z.object({ generated: z.number().int(), failed: z.number().int(), excluded: z.number().int() });

export const batchEntity = z
  .object({
    id: z.string().uuid(),
    reference: z.string(),
    kind: z.enum(BATCH_KINDS),
    series: z.enum(BATCH_SERIES).meta({ description: "monthly: one statement per investor and month. periodic: the quarterly and annual statements of each investment whose window ended in one week." }),
    month: z.string().meta({ description: "YYYY-MM: the month (for a periodic batch, the month its week starts in)." }),
    periodStart: z.string().meta({ description: "The first day the batch covers: the 1st of the month, or the Monday of the week." }),
    periodEnd: z.string().meta({ description: "The last day: the month's last day, or the Sunday." }),
    sequence: z.number().int().meta({ description: "1 for the monthly or weekly batch; 2, 3 ... for follow-ups and corrections of the same period." }),
    status: z.enum(BATCH_STATUSES),
    stillBuilding: z.boolean().meta({ description: "True while the job is still preparing the statements; nothing can be raised or changed one by one until it is false." }),
    generation: z.number().int(),
    counts,
    followsBatch: z.object({ id: z.string().uuid(), reference: z.string() }).nullable(),
    approvalRequestId: z.string().uuid().nullable(),
    builtBy: actorEntity.nullable().meta({ description: "Null when a job built it." }),
    createdAt: z.string().datetime(),
    builtAt: z.string().datetime().nullable(),
    publishedAt: z.string().datetime().nullable(),
    announced: z.object({ told: z.number().int(), total: z.number().int() }).nullable().meta({ description: "Once published: how many investors have been told (bell and email) out of how many were issued a statement." }),
  })
  .meta({ id: "StatementBatch" });

export const batchItemEntity = z
  .object({
    id: z.string().uuid(),
    investor: z.object({ id: z.string().uuid(), name: z.string(), rfid: z.string().nullable() }),
    investment: z.object({ id: z.string().uuid(), internalRef: z.string() }).nullable().meta({ description: "A quarterly or annual statement's investment; null in a monthly batch." }),
    statementKind: z.enum(["quarterly", "annual"]).nullable().meta({ description: "Null in a monthly batch." }),
    periodStart: z.string().nullable().meta({ description: "The window a quarterly or annual statement covers (YYYY-MM-DD); null in a monthly batch." }),
    periodEnd: z.string().nullable(),
    periodNumber: z.number().int().positive().nullable().meta({ description: "A quarterly statement's quarter within the investment year (1 to 4), or an annual statement's year (1, 2 ...), as its PDF prints them; null in a monthly batch." }),
    yearNumber: z.number().int().positive().nullable().meta({ description: "A quarterly statement's investment year; null for an annual statement and in a monthly batch." }),
    status: z.enum(ITEM_STATUSES),
    statement: z.object({ id: z.string().uuid(), version: z.number().int() }).nullable(),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
    excluded: z.object({ reason: z.string(), by: actorEntity.nullable() }).nullable(),
    correction: z.object({ replacesStatementId: z.string().uuid(), reason: z.string() }).nullable(),
    notifiedAt: z.string().datetime().nullable(),
  })
  .meta({ id: "StatementBatchItem" });
