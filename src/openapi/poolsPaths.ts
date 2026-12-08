import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import {
  addMemberSchema,
  createPoolSchema,
  dissolvePoolSchema,
  investorPoolingDisclaimerResponseSchema,
  listPoolsQuerySchema,
  listPoolsResponseSchema,
  poolDetailResponseSchema,
  poolIdParamsSchema,
  poolMemberParamsSchema,
  poolingSettingsResponseSchema,
  removeMemberSchema,
  replaceMemberSchema,
  saveDisclaimerSchema,
  savePoolingSettingsSchema,
} from "../pools/schema";

// Pooled investments: the administrators' pool management and settings, and the one investor read (the disclaimer to accept).
// Built with the same shared pieces as document.ts, passed in so this file stays a plain list of operations.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

export function poolsPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const body = (schema: unknown) => ({ content: { "application/json": { schema } } }) as never;
  const ROLES = "role: finance_admin | admin | super_admin.";
  const RULES =
    "A pool holds 2-3 investments of ONE package (a 4th only when the caller is the super admin), each with a different investor who accepted the pooling disclaimer, and (Multi-Asset Fund) the same lock-in period. The pool's total must reach the larger of $50,000 and the package's minimum. Creating or changing a pool needs no approval; activating it does (one approval for the whole pool).";

  return {
    "/investments/pooling-disclaimer": {
      get: op({
        tags: ["Investments"],
        summary: "The pooling disclaimer an investor under the package minimum accepts",
        description:
          "One text for every package. `available` is false until an administrator has written it: then do not offer pooling. Send `version` back as `poolingDisclaimerVersion` with `poolingAccepted: true` on POST /investments (or PATCH while a draft); a stale version is refused so what was shown is what was accepted. Pooling is only for an amount below the package's minimum and at least `minMemberAmount`.",
        security: [bearerAuth],
        responses: { "200": json("The disclaimer", investorPoolingDisclaimerResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/pools": {
      get: op({
        tags: ["Admin Pools"],
        summary: "List pools",
        description: `${ROLES} Open pools (forming and awaiting approval) unless \`status\` says otherwise. Newest first.`,
        security: [bearerAuth],
        requestParams: { query: listPoolsQuerySchema },
        responses: { "200": json("A page of pools", listPoolsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
      post: op({
        tags: ["Admin Pools"],
        summary: "Create a pool from selected investments",
        description: `${ROLES} ${RULES} The investments come from the Investments screen's Unassigned filter. If every member is already paid for, the pool is ready at once and its approval is raised.`,
        security: [bearerAuth],
        requestBody: body(createPoolSchema),
        responses: {
          "201": json("The pool", poolDetailResponseSchema),
          "401": notAuthenticated,
          "403": errorResponse("Not a pool role, or a 4th investment by someone other than the super admin"),
          "404": notFound,
          "409": errorResponse("An investment cannot join: not agreed to pooling, already in a pool, not signed, a different package or lock-in, or the same investor twice"),
          "422": validationFailed,
        },
      }),
    },
    "/admin/pools/settings": {
      get: op({
        tags: ["Admin Pools"],
        summary: "The pooling settings and disclaimer",
        description: `${ROLES} The disclaimer text and its version, the smallest amount a pooled member may invest, and the days before a funded, unassigned pooled investment is reported and between repeats.`,
        security: [bearerAuth],
        responses: { "200": json("The settings", poolingSettingsResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
      put: op({
        tags: ["Admin Pools"],
        summary: "Change the pooling numbers",
        description: "role: admin | super_admin. Any of the three; the ones left out keep their value. Audited with the old and new figures.",
        security: [bearerAuth],
        requestBody: body(savePoolingSettingsSchema),
        responses: { "200": json("The settings", poolingSettingsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/pools/settings/disclaimer": {
      put: op({
        tags: ["Admin Pools"],
        summary: "Write the pooling disclaimer",
        description:
          "role: admin | super_admin. Sanitised on save. Saving different text raises the version, so an investor who was shown the old text must read the new one before accepting; saving the same text changes nothing. Until it has been written, investors cannot pool. Audited (version only, never the text).",
        security: [bearerAuth],
        requestBody: body(saveDisclaimerSchema),
        responses: { "200": json("The settings", poolingSettingsResponseSchema), "400": errorResponse("Nothing to save"), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/pools/{id}": {
      get: op({
        tags: ["Admin Pools"],
        summary: "A pool: members, what stops it, its approval and its history",
        description: `${ROLES} \`blockers\` says in plain words what stops the pool being activated (empty = ready). \`approval\` is the latest activation request. \`createdBy\` and \`lastChangedBy\` are the two people who cannot approve the activation (the super admin may).`,
        security: [bearerAuth],
        requestParams: { path: poolIdParamsSchema },
        responses: { "200": json("The pool", poolDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/pools/{id}/members": {
      post: op({
        tags: ["Admin Pools"],
        summary: "Add an investment to a pool",
        description: `${ROLES} ${RULES} Adding to a pool whose approval is pending withdraws that request; the pool is checked again at once.`,
        security: [bearerAuth],
        requestParams: { path: poolIdParamsSchema },
        requestBody: body(addMemberSchema),
        responses: { "200": json("The pool", poolDetailResponseSchema), "401": notAuthenticated, "403": errorResponse("Not a pool role, or a 4th investment by someone other than the super admin"), "404": notFound, "409": errorResponse("The investment cannot join, or the pool is closed"), "422": validationFailed },
      }),
    },
    "/admin/pools/{id}/members/replace": {
      post: op({
        tags: ["Admin Pools"],
        summary: "Replace a member of a pool",
        description: `${ROLES} Takes one investment out and puts another from Unassigned in, in one step, so the pool is checked once. A reason is kept in the pool's history.`,
        security: [bearerAuth],
        requestParams: { path: poolIdParamsSchema },
        requestBody: body(replaceMemberSchema),
        responses: { "200": json("The pool", poolDetailResponseSchema), "400": errorResponse("The same investment twice"), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The new investment cannot join, or the pool is closed"), "422": validationFailed },
      }),
    },
    "/admin/pools/{id}/members/{investmentId}/remove": {
      post: op({
        tags: ["Admin Pools"],
        summary: "Take an investment out of a pool",
        description: `${ROLES} It goes back to Unassigned (the investor still agrees to pooling; any money stays parked). A pending activation request for the pool is withdrawn. A reason is kept in the pool's history. Not possible once the pool is active.`,
        security: [bearerAuth],
        requestParams: { path: poolMemberParamsSchema },
        requestBody: body(removeMemberSchema),
        responses: { "200": json("The pool", poolDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The pool is closed"), "422": validationFailed },
      }),
    },
    "/admin/pools/{id}/dissolve": {
      post: op({
        tags: ["Admin Pools"],
        summary: "Dissolve a pool",
        description: `${ROLES} Every member goes back to Unassigned and the pool ends. Only before activation.`,
        security: [bearerAuth],
        requestParams: { path: poolIdParamsSchema },
        requestBody: body(dissolvePoolSchema),
        responses: { "200": json("The pool", poolDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The pool is already active or dissolved"), "422": validationFailed },
      }),
    },
    "/admin/pools/{id}/reopen": {
      post: op({
        tags: ["Admin Pools"],
        summary: "Ask for a pool's approval again after it was turned down",
        description: `${ROLES} Only for a pool whose activation request was rejected: the members are put back and the pool is checked afresh (a new request is raised if it is still ready).`,
        security: [bearerAuth],
        requestParams: { path: poolIdParamsSchema },
        responses: { "200": json("The pool", poolDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The pool's request is still waiting, or the pool is not awaiting approval") },
      }),
    },
  };
}
