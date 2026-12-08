import type { ZodOpenApiOperationObject } from "zod-openapi";
import {
  activityQuerySchema,
  activityResponseSchema,
  documentIdParamsSchema,
  documentsResponseSchema,
  downloadLinkResponseSchema,
  investmentIdParamsSchema,
  portfolioResponseSchema,
  spreadResponseSchema,
  transactionsQuerySchema,
  transactionsResponseSchema,
} from "../portfolio/schema";
import { createStatementResponseSchema, createStatementSchema, listStatementsResponseSchema, statementIdParamsSchema } from "../statements/schema";
import { BRAND } from "../config/brand";

// The investor's read model, documents and statements (portfolio/, statements/). Built with the same shared pieces as
// document.ts, passed in so this file stays a plain list of operations.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: unknown;
  validationFailed: unknown;
  errorResponse: (description: string) => unknown;
}

const OWN = "Anything that is not the caller's own is a 404, never a 403.";
const NO_ENGINE =
  `Shows payouts paid, the next payout and ranges worked out from the investor's own signed range, principal and days (actual/365). It never carries a profit period's rate or result, the split, ${BRAND.company}'s share, a floor or cap as such, a buffer, an advance, a loss, or anything accrued but not yet paid.`;

export function portfolioPaths(s: Shared) {
  const { op, bearerAuth } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } });
  const base = { "401": s.notAuthenticated } as const;
  const responses = (value: Record<string, unknown>) => value as ZodOpenApiOperationObject["responses"];

  return {
    "/portfolio": {
      get: op({
        tags: ["Investor Portfolio"],
        summary: "The investor's returns, per investment and in total",
        description: `${NO_ENGINE} Totals across the investor's investments (committed, active capital, withdrawable, a withdrawal on its way and their sum \`currentValue\` from the ledger, paid to date, the estimate still to come, the soonest next payout) and each investment with its paid-so-far, next payout and remaining estimate. A next payout's \`amount\` is set only once its payout is raised for approval or sent; \`state\` is scheduled, being_prepared or on_its_way. Ranges are in whole dollars (minimum rounded down, maximum rounded up).`,
        security: [bearerAuth],
        responses: responses({ "200": json("The portfolio", portfolioResponseSchema), ...base }),
      }),
    },
    "/portfolio/activity": {
      get: op({
        tags: ["Investor Portfolio"],
        summary: "Recent activity on the investor's investments",
        description:
          "A feed, newest first, of what happened to the caller's own investments: committed, signed, funds received, activated, payout sent, payout paid, refund sent. Internal events and administrators' names are never included. Page with `before` set to the previous page's `nextCursor`.",
        security: [bearerAuth],
        requestParams: { query: activityQuerySchema },
        responses: responses({ "200": json("A page of activity", activityResponseSchema), ...base, "422": s.validationFailed }),
      }),
    },
    "/portfolio/transactions": {
      get: op({
        tags: ["Investor Portfolio"],
        summary: `Money that moved between the investor's bank and ${BRAND.company}`,
        description:
          `Newest first, the caller's own only: deposits applied to their investments (\`deposit_received\` for the first on an investment, \`top_up_received\` for a later one) coming in, and payouts paid, withdrawals paid and refunds sent going out, each with its amount. Read from the same ledger entries as the account statement. Never an accrual, a buffer, an advance, ${BRAND.company}'s share, a fee ${BRAND.company} bore or a shortfall it absorbed. Something undone is left out: a deposit taken back off an investment, a payout or withdrawal the bank returned, a refund that failed or came back. Page with \`before\` set to the previous page's \`nextCursor\`.`,
        security: [bearerAuth],
        requestParams: { query: transactionsQuerySchema },
        responses: responses({ "200": json("A page of transactions", transactionsResponseSchema), ...base, "422": s.validationFailed }),
      }),
    },
    "/investments/{id}/spread": {
      get: op({
        tags: ["Investor Portfolio"],
        summary: "Where an investment's money was deployed",
        description: `The category mix frozen when the investment was activated and the amounts posted into each category then. A later change to the package's mix does not change it. Empty before activation. ${OWN}`,
        security: [bearerAuth],
        requestParams: { path: investmentIdParamsSchema },
        responses: responses({ "200": json("The spread", spreadResponseSchema), ...base, "404": s.errorResponse("Not one of the caller's own investments") }),
      }),
    },
    "/documents": {
      get: op({
        tags: ["Investor Documents"],
        summary: "The investor's documents",
        description: `Every signed agreement (with its signing certificate as \`signingCertificateId\`, and the countersigned scan when ${BRAND.company} has uploaded one), the investment confirmation of each activated investment (kind \`investment_certificate\`), each payout advice, each withdrawal confirmation (only while its payment stands: one the bank returned is no longer listed), the maturity statement, each account statement, each published monthly statement and each published quarterly and annual statement of an investment (kinds \`quarterly_statement\`, \`annual_statement\`; a corrected one in place of the statement it replaces), newest first. No file location is returned: use the download endpoint.`,
        security: [bearerAuth],
        responses: responses({ "200": json("The documents", documentsResponseSchema), ...base }),
      }),
    },
    "/documents/{kind}/{id}/download": {
      get: op({
        tags: ["Investor Documents"],
        summary: "A short-lived download link for one document",
        description: `Works at any time, for the owner only. The link expires after \`expiresInSeconds\` (about a minute): ask again for a new one rather than storing it. ${OWN}`,
        security: [bearerAuth],
        requestParams: { path: documentIdParamsSchema },
        responses: responses({ "200": json("The link", downloadLinkResponseSchema), ...base, "404": s.errorResponse("Not one of the caller's own documents") }),
      }),
    },
    "/statements": {
      post: op({
        tags: ["Investor Documents"],
        summary: "Generate an account statement for a date range",
        description:
          `Cash entries only (deposits, the bank charges ${BRAND.company} covered, capital deployed at activation, payouts and refunds), read from ledger postings so its totals equal the ledger's for the same days, with the investor's RFID. It is kept privately and hashed. At most 5 years (422) and at most 10 an hour per investor (429). Download it from /statements/{id}/download or /documents.`,
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: createStatementSchema } } },
        responses: responses({
          "201": json("The statement and its totals", createStatementResponseSchema),
          ...base,
          "404": s.errorResponse("investmentId is not one of the caller's own investments"),
          "422": s.validationFailed,
          "429": s.errorResponse("Too many statements asked for in the last hour"),
        }),
      }),
      get: op({
        tags: ["Investor Documents"],
        summary: "The account statements the investor has generated",
        security: [bearerAuth],
        responses: responses({ "200": json("The statements", listStatementsResponseSchema), ...base }),
      }),
    },
    "/statements/{id}/download": {
      get: op({
        tags: ["Investor Documents"],
        summary: "A short-lived download link for one account statement",
        description: OWN,
        security: [bearerAuth],
        requestParams: { path: statementIdParamsSchema },
        responses: responses({ "200": json("The link", downloadLinkResponseSchema), ...base, "404": s.errorResponse("Not one of the caller's own statements") }),
      }),
    },
  };
}
