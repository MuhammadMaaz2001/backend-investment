import { z } from "zod";
import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import {
  batchEntity,
  batchIdParamSchema,
  batchItemEntity,
  batchItemParamSchema,
  buildBatchSchema,
  correctionsSchema,
  excludeInvestorSchema,
  listBatchItemsQuerySchema,
  listBatchesQuerySchema,
  regenerateBatchSchema,
} from "../statements/adminSchema";
import { reportEntity, reportFileParamSchema, reportIdParamSchema, reportKindEntity, listReportsQuerySchema, requestReportSchema } from "../reports/schema";

// Slice 7.5 and 7.6: the administrators' batches of statements (monthly, and the weekly quarterly and annual ones) and the reports. (An investor
// sees an approved statement in GET /documents as kind `monthly_statement`, `quarterly_statement` or `annual_statement`; nothing else here is
// investor-facing.) Built with the same shared pieces as document.ts.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

const page = { page: z.number().int(), pageSize: z.number().int(), total: z.number().int() };

export function statementsPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const body = (schema: unknown) => ({ content: { "application/json": { schema } } }) as never;
  const conflict = errorResponse("The action is not allowed in the current state");

  const READ = "role: finance_admin | admin | super_admin.";
  const REPORTS = "role: each kind its own (see the kinds list): finance_admin | admin | super_admin for the money reports, compliance_admin | admin | super_admin for the KYC/KYB report, admin | super_admin for the audit log export. A kind outside the viewer's roles is 403: asked for, named in the list's filter, opened or downloaded; the list shows only the kinds the viewer may read.";
  const MANAGE = "role: admin | super_admin.";
  const batchRes = json("The batch", z.object({ batch: batchEntity }));
  const batchOp = (summary: string, description: string, who: string, schema?: unknown, ok = "200") =>
    op({
      tags: ["Admin Statements"],
      summary,
      description: `${who} ${description}`,
      security: [bearerAuth],
      requestParams: { path: batchIdParamSchema },
      ...(schema ? { requestBody: body(schema) } : {}),
      responses: { [ok]: batchRes, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, ...(schema ? { "422": validationFailed } : {}) },
    });

  return {
    "/admin/statement-batches": {
      get: op({
        tags: ["Admin Statements"],
        summary: "List batches of statements",
        description: `${READ} Newest period first. Two series: \`monthly\` (a batch per month, built by the job on the 1st) and \`periodic\` (a batch per week, built by the job every Monday, holding the quarterly and annual statements of every investment whose window ended in that week; each investment's quarters and years count from its own start date). Follow-up batches issue what a published batch left out; correction batches issue corrected versions; both stay in their series. \`month\` filters the monthly series, \`week\` (the Monday) the periodic one.`,
        security: [bearerAuth],
        requestParams: { query: listBatchesQuerySchema },
        responses: { "200": json("A page of batches", z.object({ batches: z.array(batchEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
      post: op({
        tags: ["Admin Statements"],
        summary: "Build a month's or a week's statements now",
        description: `${MANAGE} What the jobs do, for a period that is over and has no live batch: \`month\` builds that month's monthly statements; \`week\` (its Monday) builds the quarterly and annual statements whose window ended in that week (also a week the weekly job skipped or a batch that was discarded). 202: the batch is made and fills in the background (\`stillBuilding\` is true until it has). When it has finished the system raises ONE \`statement_batch:publish\` approval, which any admin or the super admin can decide; nothing reaches an investor before that.`,
        security: [bearerAuth],
        requestBody: body(buildBatchSchema),
        responses: { "202": batchRes, "401": notAuthenticated, "403": forbidden, "409": conflict, "422": validationFailed },
      }),
    },
    "/admin/statement-batches/corrections": {
      post: op({
        tags: ["Admin Statements"],
        summary: "Issue corrected statements",
        description: `${MANAGE} A published statement is never edited. This makes a NEW version (marked Corrected, replacing the original in the investor's documents; the original is kept) for each statement named, in one correction batch that is approved the same way and then emailed to the investor. Each reason is kept internally and is never printed on the statement or sent. All statements must be published statements of one series: monthly statements of the same month, or quarterly and annual statements first issued in the same week (one per investment and kind). Each must be the latest version (a correction is corrected by a newer version, never beside it). At most 50.`,
        security: [bearerAuth],
        requestBody: body(correctionsSchema),
        responses: { "201": batchRes, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, "422": validationFailed },
      }),
    },
    "/admin/statement-batches/{id}": {
      get: op({
        tags: ["Admin Statements"],
        summary: "One batch",
        description: `${READ} With its counts, status, approval request and, once published, how many investors have been told.`,
        security: [bearerAuth],
        requestParams: { path: batchIdParamSchema },
        responses: { "200": batchRes, "401": notAuthenticated, "403": forbidden, "404": notFound },
      }),
    },
    "/admin/statement-batches/{id}/items": {
      get: op({
        tags: ["Admin Statements"],
        summary: "The statements in a batch",
        description: `${READ} Each item's statement (with its version), or why there is none (a failed one with a plain-words message, or an exclusion with its reason). A monthly batch has one item per investor; a periodic one an item per investment, kind and window (\`investment\`, \`statementKind\`, \`periodStart\`/\`periodEnd\`), so an investor may have several. \`search\` matches name, RFID or investment reference.`,
        security: [bearerAuth],
        requestParams: { path: batchIdParamSchema, query: listBatchItemsQuerySchema },
        responses: { "200": json("A page of items", z.object({ items: z.array(batchItemEntity), ...page })), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/statement-batches/{id}/items/{itemId}/download": {
      get: op({
        tags: ["Admin Statements"],
        summary: "Open one statement to check it",
        description: `${READ} A link that works for a minute to the stored PDF, for review before approval (or to look at an original after a correction). Each open is audited (ids only).`,
        security: [bearerAuth],
        requestParams: { path: batchItemParamSchema },
        responses: { "200": json("The link", z.object({ url: z.string(), filename: z.string(), expiresInSeconds: z.number().int() })), "401": notAuthenticated, "403": forbidden, "404": notFound },
      }),
    },
    "/admin/statement-batches/{id}/regenerate": {
      post: op({
        tags: ["Admin Statements"],
        summary: "Regenerate a statement, or the whole batch",
        description: `${MANAGE} Only while the batch is being built or was rejected (reopen one that is waiting for approval first); after approval it is refused for good. With \`itemId\` (or, in a monthly batch, \`investorId\`): that statement is made again now (200, with \`outcome\`). With neither: the whole monthly or weekly batch is thrown away and built again in the background (202).`,
        security: [bearerAuth],
        requestParams: { path: batchIdParamSchema },
        requestBody: body(regenerateBatchSchema),
        responses: {
          "200": json(
            "One investor's statement was made again",
            z.object({
              outcome: z.enum(["generated", "failed", "exists", "closed"]).meta({
                description:
                  "generated: the new statement is in the batch. failed: it could not be made (the item says why; fix it and regenerate, or leave the investor out). exists: someone else made it at the same moment. closed: the batch changed meanwhile (reopened, regenerated or approved), so nothing was made.",
              }),
              batch: batchEntity,
            }),
          ),
          "202": json("The whole batch is being built again", z.object({ batch: batchEntity })),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": conflict,
          "422": validationFailed,
        },
      }),
    },
    "/admin/statement-batches/{id}/exclude": {
      post: batchOp(
        "Leave a statement out of a batch",
        "Only before approval. Name the item (\`itemId\`; required in a periodic batch) or, in a monthly batch, the investor. The statement (if any) is removed and the reason kept; it is issued in a follow-up batch once the problem is dealt with.",
        MANAGE,
        excludeInvestorSchema,
      ),
    },
    "/admin/statement-batches/{id}/reopen": {
      post: batchOp("Take a batch back from the approvers", "A batch waiting for approval goes back to being built, its request withdrawn, so it can be changed. Refused once published.", MANAGE),
    },
    "/admin/statement-batches/{id}/raise": {
      post: batchOp(
        "Put a changed batch before the approvers again",
        "After a rejection or after changes to a reopened batch. Refused while the statements are still being prepared, when nothing in the batch has a statement, or when a statement due in the period (an investor's, or an investment's window) has neither a statement nor a reason for being left out. The person who raises it cannot approve it (the super admin excepted).",
        READ,
      ),
    },
    "/admin/statement-batches/{id}/discard": {
      post: batchOp("Throw a batch away", "Only before approval. Its statements and files are deleted; the month or week can be built again (the weekly job never rebuilds a discarded week by itself).", MANAGE),
    },
    "/admin/statement-batches/{id}/follow-up": {
      post: batchOp(
        "Issue what a published batch left out",
        "For the statements that failed or were left out, and have not been issued since: a small follow-up batch of the same series and period (up to 200), approved the same way. One at a time.",
        MANAGE,
        undefined,
        "201",
      ),
    },

    // ------------------------------------------------------------ reports
    "/admin/reports/kinds": {
      get: op({
        tags: ["Admin Reports"],
        summary: "The reports that can be asked for",
        description: `${REPORTS} Each kind with how it is asked for (\`as_of\`: a day; \`range\`: a month or a from-to of at most 12 months) and the files it makes.`,
        security: [bearerAuth],
        responses: { "200": json("The kinds", z.object({ kinds: z.array(reportKindEntity) })), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/reports": {
      get: op({
        tags: ["Admin Reports"],
        summary: "List reports",
        description: `${REPORTS} Newest first: the ones the monthly job made and the ones admins asked for.`,
        security: [bearerAuth],
        requestParams: { query: listReportsQuerySchema },
        responses: { "200": json("A page of reports", z.object({ reports: z.array(reportEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
      post: op({
        tags: ["Admin Reports"],
        summary: "Ask for a report",
        description: `${REPORTS} Always makes a NEW report (the earlier ones are kept): a snapshot of the data at the moment it is made, produced in the background. 202 with the report \`queued\`; read it by its id until \`ready\`, then download its files. Limited to 10 an hour per admin (429 with Retry-After). A kind whose \`input\` is \`as_of\` takes \`asOf\` (or a \`month\`, meaning the last day of it); a \`range\` kind takes a \`month\` or \`from\` and \`to\`. A report over 1,000,000 rows fails with \`REPORT_TOO_LARGE\` (ask for a shorter period).`,
        security: [bearerAuth],
        requestBody: body(requestReportSchema),
        responses: { "202": json("Accepted", z.object({ report: reportEntity })), "401": notAuthenticated, "403": forbidden, "422": validationFailed, "429": errorResponse("Too many reports asked for in the last hour") },
      }),
    },
    "/admin/reports/{id}": {
      get: op({
        tags: ["Admin Reports"],
        summary: "One report",
        description: `${REPORTS} Its status and, once ready, its files.`,
        security: [bearerAuth],
        requestParams: { path: reportIdParamSchema },
        responses: { "200": json("The report", z.object({ report: reportEntity })), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/reports/{id}/files/{fileId}/download": {
      get: op({
        tags: ["Admin Reports"],
        summary: "Download a report file",
        description: `${REPORTS} A link that works for five minutes to the stored file. Each open is audited (ids only).`,
        security: [bearerAuth],
        requestParams: { path: reportFileParamSchema },
        responses: { "200": json("The link", z.object({ url: z.string(), filename: z.string(), format: z.enum(["pdf", "xlsx", "csv"]), expiresInSeconds: z.number().int() })), "401": notAuthenticated, "403": forbidden, "404": notFound },
      }),
    },
  };
}
