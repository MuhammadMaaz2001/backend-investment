import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import { packageIdParamSchema } from "../packages/schema";
import {
  adminPerformanceResponseSchema,
  investorPerformanceResponseSchema,
  performanceSettingsResponseSchema,
  performanceYearParamsSchema,
  raisePerformanceResponseSchema,
  savePerformanceSettingsSchema,
} from "../packages/performance/schema";

// Historical performance on package pages (packages/performance/). Built with the same shared pieces as document.ts.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

export function packagePerformancePaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, validationFailed, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const body = (schema: unknown) => ({ content: { "application/json": { schema } } }) as never;
  const FIGURE =
    "The figure for a calendar year is the average annual return credited to the package's investors over that year: what was credited for the year's days / (capital x days / 365) x 100, rounded half-up to one decimal. Every credit counts whatever the investment's tenure; a profit period that runs across 31 December is shared between the two years by days. A year can have a figure only when it has ended, every day from 1 January (or the package's first earning day, in its first year: at least 90 days) to 31 December is in a published, fully applied profit period with no reversal waiting, at least the minimum number of distinct investors were credited (setting, default 5), and it is not a loss.";

  return {
    "/admin/packages/{id}/performance": {
      get: op({
        tags: ["Packages"],
        summary: "A package's historical performance, year by year",
        description: `role: admin | super_admin. ${FIGURE} Every year from the package's first earning year to the last year that ended, newest first: its live figure (\`current\`: waiting for approval or published), else a \`preview\` with \`canRaise\` and the \`blockers\` a raise would refuse with, and the \`history\` of figures no longer live.`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema },
        responses: { "200": json("Each year", adminPerformanceResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package not found"), "422": validationFailed },
      }),
    },
    "/admin/packages/{id}/performance/{year}": {
      post: op({
        tags: ["Packages"],
        summary: "Raise one year's figure for approval",
        description: `role: admin | super_admin. Works the year out now and raises \`package_performance:publish\`: another admin or the super admin approves it in the Approval Center (never the maker); the super admin's own raise publishes at once (no step-up code: no money moves). ${FIGURE} 409 PERFORMANCE_NOT_READY with \`error.details.blockers\` (the GET's list) when anything stops it; 409 when the year already has a figure waiting or published. At approval the year is worked out again: a blocker is 409 PERFORMANCE_NOT_READY, and credits that changed since the raise (a different inputs hash) are 409 PERFORMANCE_INPUTS_CHANGED; nothing is published and the request stays pending (withdraw it and raise again). A published figure is retracted by itself when a profit period overlapping its year is reversed (a waiting one is withdrawn).`,
        security: [bearerAuth],
        requestParams: { path: performanceYearParamsSchema },
        responses: {
          "201": json("The figure and its approval request", raisePerformanceResponseSchema),
          "401": notAuthenticated,
          "403": forbidden,
          "404": errorResponse("Package not found"),
          "409": errorResponse("Not ready (PERFORMANCE_NOT_READY, with error.details.blockers), or already waiting or published"),
          "422": validationFailed,
        },
      }),
    },
    "/admin/package-performance/settings": {
      get: op({
        tags: ["Packages"],
        summary: "The historical performance setting",
        description: "role: admin | super_admin. The fewest distinct investors a year must have been credited to before its figure can be raised or approved (default 5).",
        security: [bearerAuth],
        responses: { "200": json("The setting", performanceSettingsResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
      put: op({
        tags: ["Packages"],
        summary: "Change the historical performance setting",
        description: "role: super_admin only. Audited with the old and new value. It applies to raises and approvals from now on; figures already published are not touched.",
        security: [bearerAuth],
        requestBody: body(savePerformanceSettingsSchema),
        responses: { "200": json("The setting", performanceSettingsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/packages/{id}/performance": {
      get: op({
        tags: ["Investor Packages"],
        summary: "A package's historical performance",
        description:
          "role: investor | premium_investor (an agent gets 403). A published package's published figures; an archived package's only for someone who holds it; else 404. Each year: the average annual return credited to the package's investors that year (one decimal), and the label to show (\"2025\", or \"From 14 March 2025\" for a partial first year). Show `footnote` with them. Empty `years` = show nothing.",
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema },
        responses: { "200": json("The published figures", investorPerformanceResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package not found"), "422": validationFailed },
      }),
    },
  };
}
