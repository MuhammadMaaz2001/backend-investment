import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import { adminStatsResponseSchema, assignableAdminsResponseSchema, investorStatsResponseSchema } from "../dashboard/statsSchema";
import { BRAND } from "../config/brand";

// The dashboards' numbers (read-only) and the list of admins a ticket can be given to.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
}

export function statsPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  return {
    "/admin/dashboard/stats": {
      get: op({
        tags: ["Admin Dashboard"],
        summary: "The admin dashboard's totals and charts",
        description:
          "role: any admin. Each section is returned only to the roles that can act on it and is null otherwise: money (committed, received, pending funding), AUM by month for the last 12 months (month-end `locked_principal` balances from ledger postings) and payouts due this quarter for finance_admin | admin | super_admin; investors by country, KYC/KYB counts by status and the high-risk count for compliance_admin | admin | super_admin. Read-only.",
        security: [bearerAuth],
        responses: { "200": json("The numbers", adminStatsResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/dashboard/stats": {
      get: op({
        tags: ["Dashboard Overview"],
        summary: "The investor's own dashboard numbers",
        description:
          `The signed-in investor's data only. Upcoming payouts per investment (date and estimated range, as \`nextPayout\` in the portfolio), every payout still expected by month for the next 12 months (ranges, an amount only once raised), where the running capital sits by category (the amounts deployed at activation), payouts paid by month for the last 12 months, the projected value at maturity per investment and in total (principal plus the lowest and highest payouts still to come, from the range signed for) and the day they became a member. Never a rate, a split, ${BRAND.company}'s share, the buffer or an advance.`,
        security: [bearerAuth],
        responses: { "200": json("The numbers", investorStatsResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/admins/assignable": {
      get: op({
        tags: ["Admin Management"],
        summary: "Admins a ticket can be assigned to",
        description: "role: any admin. Active admin and super admin users as {id, name} (the name given at invitation, or the sign-in address when none was).",
        security: [bearerAuth],
        responses: { "200": json("The list", assignableAdminsResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
  };
}
