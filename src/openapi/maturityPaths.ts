import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import {
  cancelEarlyExitResponseSchema,
  commitReinvestmentSchema,
  earlyExitRequestSchema,
  maturityRequestIdParamsSchema,
  ownEarlyExitResponseSchema,
  requestEarlyExitResponseSchema,
} from "../maturity/schema";
import {
  adminEarlyExitResponseSchema,
  decideEarlyExitSchema,
  earlyExitIdParamsSchema,
  listEarlyExitsQuerySchema,
  listEarlyExitsResponseSchema,
  raiseEarlyExitSettlementResponseSchema,
  raiseEarlyExitSettlementSchema,
} from "../maturity/adminSchema";
import { investmentResponseSchema } from "../investments/schema";
import { z } from "zod";

const commitReinvestmentResponseSchema = investmentResponseSchema.extend({ resumed: z.boolean().meta({ description: "True when the new investment had already been started: nothing new was made." }) });
import {
  activateReinvestmentResponseSchema,
  adminRequestResponseSchema,
  confirmPlanSchema,
  listRequestsQuerySchema,
  listRequestsResponseSchema,
  reinvestmentParamsSchema,
  requestIdParamsSchema,
} from "../maturity/adminSchema";
import {
  cancelMaturityRequestResponseSchema,
  maturityInvestmentParamsSchema,
  maturityRequestResponseSchema,
  maturityRequestSchema,
  ownMaturityResponseSchema,
} from "../maturity/schema";
import {
  investmentIdParamsSchema,
  listMaturityQuerySchema,
  listMaturityResponseSchema,
  maturityDetailEntity,
  maturityNoticeResponseSchema,
  raiseSettlementResponseSchema,
  raiseSettlementSchema,
  settlementIdParamsSchema,
  settlementPreviewResponseSchema,
  settlementResponseSchema,
} from "../maturity/adminSchema";
import {
  holdWithdrawalSchema,
  listWithdrawalsQuerySchema,
  listWithdrawalsResponseSchema,
  noteSchema,
  raiseWithdrawalResponseSchema,
  raiseWithdrawalSchema,
  withdrawalIdParamsSchema,
  withdrawalResponseSchema,
} from "../withdrawals/adminSchema";
import { BRAND } from "../config/brand";

// Slice 5: maturity, early exit and withdrawals. Built with the same shared pieces as document.ts, passed in so this file stays a plain list of operations.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

export function maturityPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;

  return {
    "/investments/{id}/maturity": {
      get: op({
        tags: ["Maturity"],
        summary: "When an investment matures and where it stands",
        description:
          "The signed-in investor's own investment (anyone else's, or one with no maturity: 404). `state` runs running -> notice_sent -> matured -> settled -> closed. `amountDue` is the only figure about the money at maturity, null until the investment has been settled. `canRequest` says whether you can tell us what you want to do.",
        security: [bearerAuth],
        requestParams: { path: maturityInvestmentParamsSchema },
        responses: { "200": json("Where it stands", ownMaturityResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/investments/{id}/maturity/request": {
      post: op({
        tags: ["Maturity"],
        summary: "Tell us what you want to do with a maturing investment",
        description:
          "Allowed once we have sent the maturity notice, or the investment has matured. withdraw, reinvest (everything, into any published package) or partial (an amount of at least $50,000, or the package's own minimum if higher, and less than everything; the rest is withdrawn). Nothing happens automatically: an administrator speaks with you and confirms. A repeat while a request is open returns it (200, `alreadyOpen`). 409 when it is too early.",
        security: [bearerAuth],
        requestParams: { path: maturityInvestmentParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: maturityRequestSchema } } },
        responses: { "201": json("Your request", maturityRequestResponseSchema), "200": json("You already had an open request", maturityRequestResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Too early, or the package cannot be invested in"), "422": validationFailed },
      }),
    },
    "/investments/{id}/maturity/request/cancel": {
      post: op({
        tags: ["Maturity"],
        summary: "Withdraw your request",
        description: "Only while it is still waiting for us to take it up; after that, tell us and an administrator changes it (409).",
        security: [bearerAuth],
        requestParams: { path: maturityInvestmentParamsSchema },
        responses: { "200": json("The cancelled request", cancelMaturityRequestResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Nothing waiting to be cancelled") },
      }),
    },
    "/investments/{id}/early-exit": {
      get: op({
        tags: ["Maturity"],
        summary: "Your latest early exit request",
        description: "The signed-in investor's own investment. `request` is null if you have never asked. `decisionNote` and `conditions` are written for you and are plain text.",
        security: [bearerAuth],
        requestParams: { path: maturityInvestmentParamsSchema },
        responses: { "200": json("Your latest request", ownEarlyExitResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
      post: op({
        tags: ["Maturity"],
        summary: "Ask in writing to exit early",
        description:
          "Clause 12 of your agreement: you may ask to withdraw before the end of the lock-in period, and the company may approve, reject, defer or attach conditions, and may apply costs and deductions if it approves. Only while the investment is running. A repeat while one is open returns it (200, `alreadyOpen`). Nothing is paid or changed by asking.",
        security: [bearerAuth],
        requestParams: { path: maturityInvestmentParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: earlyExitRequestSchema } } },
        responses: { "201": json("Your request", requestEarlyExitResponseSchema), "200": json("You already had an open request", requestEarlyExitResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The investment is not running"), "422": validationFailed },
      }),
    },
    "/investments/{id}/early-exit/cancel": {
      post: op({
        tags: ["Maturity"],
        summary: "Withdraw your early exit request",
        description: "Only before the company has approved it; after that, tell us and an administrator changes it (409).",
        security: [bearerAuth],
        requestParams: { path: maturityInvestmentParamsSchema },
        responses: { "200": json("The cancelled request", cancelEarlyExitResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Nothing that can still be withdrawn") },
      }),
    },
    "/admin/early-exits": {
      get: op({
        tags: ["Admin Early Exits"],
        summary: "Early exit requests",
        description: "role: finance_admin | admin | super_admin. Oldest first. `status=awaiting_decision` is the dashboard's count. Shows the investor's message (plain text: escape it), the company's decision and the settlement with its deductions, if raised.",
        security: [bearerAuth],
        requestParams: { query: listEarlyExitsQuerySchema },
        responses: { "200": json("A page of requests", listEarlyExitsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/early-exits/{id}": {
      get: op({
        tags: ["Admin Early Exits"],
        summary: "One early exit request",
        description: "role: finance_admin | admin | super_admin.",
        security: [bearerAuth],
        requestParams: { path: earlyExitIdParamsSchema },
        responses: { "200": json("The request", adminEarlyExitResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/early-exits/{id}/decision": {
      post: op({
        tags: ["Admin Early Exits"],
        summary: "The company's decision on an early exit request",
        description:
          "role: admin | super_admin. Clause 12: approve, reject, defer or condition. The note is written for the investor to read and is required to reject, defer or condition; `conditions` is required with `condition`. Can be changed (for example from deferred to approve) until the deductions have been raised. The investor is told in the app. Approving needs the investment to be still running (409 otherwise). Audited with ids and the outcome only, never the notes.",
        security: [bearerAuth],
        requestParams: { path: earlyExitIdParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: decideEarlyExitSchema } } },
        responses: { "200": json("The request", adminEarlyExitResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Already settled, rejected or withdrawn, or the deductions are already raised, or the investment is not running"), "422": validationFailed },
      }),
    },
    "/admin/early-exits/{id}/settlement": {
      post: op({
        tags: ["Admin Early Exits"],
        summary: "Raise the deductions and the settlement of an approved early exit",
        description:
          `role: finance_admin | admin | super_admin raise; admin | super_admin approve, never the one who raised it (the super admin may act alone with a fresh authenticator code in X-Step-Up-Code). The company must have approved the request. \`deductions\` are the costs and deductions Clause 12 allows, each with a category and a note (an empty list means none). On approval the exit takes effect that day: the investment stops earning (its maturity date becomes that day; the signed date is kept), any unpaid agent commission is clawed back, and the investment's settlement is completed as soon as every profit period covering its earning days is published and accrued (for an exit mid-quarter, when that quarter's period closes): the principal is unlocked, the buffer goes to ${BRAND.company}, the advance is recovered or written off, and the deductions are taken from what the investor is owed. The investor then withdraws or reinvests the amount due as after maturity. The buffer, the advance and the date are provisional until then.`,
        security: [bearerAuth],
        requestParams: { path: earlyExitIdParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: raiseEarlyExitSettlementSchema } } },
        responses: { "201": json("Waiting for approval (or in effect at once when the super admin raised it)", raiseEarlyExitSettlementResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not approved, not running, or a settlement exists"), "422": validationFailed },
      }),
    },
    "/maturity/requests/{id}/commit-reinvestment": {
      post: op({
        tags: ["Maturity"],
        summary: "Start the new investment from the terms we agreed",
        description:
          "Allowed once an administrator has confirmed the terms of your reinvestment (`request.plan`). Creates the new investment as a draft with the amount, package, term and payout schedule fixed (they cannot be changed afterwards), recording your acceptance of the package's disclaimer and the professional investor declaration. Then continue exactly as for any investment: confirm your details and sign the new agreement. There is no payment to make: it is funded from your matured principal. A repeat returns the same investment (200, `resumed`). 409 when the terms are not confirmed yet, or you already have an unfinished investment in that package.",
        security: [bearerAuth],
        requestParams: { path: maturityRequestIdParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: commitReinvestmentSchema } } },
        responses: { "201": json("The new draft investment", commitReinvestmentResponseSchema), "200": json("It was already started", commitReinvestmentResponseSchema), "400": errorResponse("A declaration was not accepted"), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not agreed yet, or an unfinished investment already exists"), "422": validationFailed },
      }),
    },
    "/admin/maturity/requests": {
      get: op({
        tags: ["Admin Maturity"],
        summary: "What investors have asked for at maturity",
        description: "role: finance_admin | admin | super_admin. Oldest first. `state=ready_to_fund` is the reinvestments whose new agreement is signed and which wait to be activated; the dashboard counts are the size of these lists. Includes admin-only notes.",
        security: [bearerAuth],
        requestParams: { query: listRequestsQuerySchema },
        responses: { "200": json("A page of requests", listRequestsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/maturity/investments/{id}/plan": {
      post: op({
        tags: ["Admin Maturity"],
        summary: "Confirm the terms of a reinvestment",
        description:
          "role: admin | super_admin. After speaking with the investor. Needs a settled investment. Sets the amount aside (it can no longer be withdrawn) and tells the investor they can start the new agreement. Any published package; a tenure only for the Multi-Asset Fund; at least $50,000 or the package's own minimum if higher; leave `amount` out to reinvest everything left, or give a part (less than everything) and the rest is withdrawn. Confirming again replaces the terms until the investor has started signing. Creates the request if the investor had not made one.",
        security: [bearerAuth],
        requestParams: { path: investmentIdParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: confirmPlanSchema } } },
        responses: { "200": json("The request with its confirmed terms", adminRequestResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not settled, signing already started, or the package cannot be invested in"), "422": validationFailed },
      }),
    },
    "/admin/maturity/requests/{id}/decline": {
      post: op({
        tags: ["Admin Maturity"],
        summary: "Decline a request",
        description: "role: admin | super_admin. A note is required (admin-only). Frees any amount set aside. Refused once the investor has started signing (409).",
        security: [bearerAuth],
        requestParams: { path: requestIdParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: noteSchema } } },
        responses: { "200": json("The declined request", adminRequestResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not open, or signing has started"), "422": validationFailed },
      }),
    },
    "/admin/maturity/reinvestments/{newInvestmentId}/activate": {
      post: op({
        tags: ["Admin Maturity"],
        summary: "Fund and activate a signed reinvestment",
        description:
          "role: finance_admin | admin | super_admin raise; admin | super_admin approve, never the one who raised it (the super admin may act alone with a fresh authenticator code in X-Step-Up-Code). The new agreement must be signed. On approval, in one transaction: the principal is locked into the new investment and the pool moves to the new package's mix (no cash moves), and the investment is activated exactly as a funded one is, with its own dates; the matured investment is closed out if that was the last of its amount due. Returns the new investment's id and status (`active` at once when the super admin raised it).",
        security: [bearerAuth],
        requestParams: { path: reinvestmentParamsSchema },
        responses: { "201": json("Waiting for approval, or activated", activateReinvestmentResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not signed, already waiting, or no longer matches the agreed terms"), "422": validationFailed },
      }),
    },
    "/admin/maturity/investments": {
      get: op({
        tags: ["Admin Maturity"],
        summary: "Investments approaching or past their maturity date",
        description:
          "role: finance_admin | admin | super_admin. Default state=upcoming (active investments, soonest first). The admin dashboard's maturity counts are the size of this list for the same query. `noticeSentAt` says whether the investor has been sent their maturity notice.",
        security: [bearerAuth],
        requestParams: { query: listMaturityQuerySchema },
        responses: { "200": json("A page of investments", listMaturityResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/maturity/investments/{id}": {
      get: op({
        tags: ["Admin Maturity"],
        summary: "One investment's maturity view",
        description:
          "role: finance_admin | admin | super_admin. For the maturity panel, in one read: the list row, the settlement `preview` with its `blockers`, the live settlement, the investor's latest request with the terms an admin confirmed (`request.plan`; includes the admin-only note), what is left of the amount due, the live withdrawal and the latest early exit. Only a running or matured investment has a maturity (404 otherwise). Admin-only: never shown to an investor.",
        security: [bearerAuth],
        requestParams: { path: investmentIdParamsSchema },
        responses: { "200": json("The maturity view", maturityDetailEntity), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/maturity/investments/{id}/notice": {
      post: op({
        tags: ["Admin Maturity"],
        summary: "Send the investor their maturity notice",
        description:
          "role: admin | super_admin. Tells the investor in the app (no amount, no detail) that the investment is approaching maturity. Exactly once: a repeat is a 200 with `alreadySent: true` and sends nothing. Only an active or matured investment has a notice to send (409 otherwise).",
        security: [bearerAuth],
        requestParams: { path: investmentIdParamsSchema },
        responses: { "200": json("The notice and when it was sent", maturityNoticeResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The investment is not running or matured"), "422": validationFailed },
      }),
    },
    "/admin/maturity/investments/{id}/settlement/preview": {
      get: op({
        tags: ["Admin Maturity"],
        summary: "What settling a matured investment would do, and what stands in the way",
        description:
          `role: finance_admin | admin | super_admin. The principal to unlock, the buffer that stays with ${BRAND.company}, the ${BRAND.companyWord} advance still unrecovered (the most that can be deducted from principal), and \`blockers\`: a settlement cannot be raised until every profit period covering the investment's earning days is published and accrued. Admin-only: none of these figures is ever shown to an investor.`,
        security: [bearerAuth],
        requestParams: { path: investmentIdParamsSchema },
        responses: { "200": json("The preview", settlementPreviewResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/maturity/investments/{id}/settlement": {
      post: op({
        tags: ["Admin Maturity"],
        summary: "Raise the settlement of a matured investment for approval",
        description:
          `role: finance_admin | admin | super_admin raise; admin | super_admin approve, never the one who raised it (the super admin may act alone with a fresh authenticator code in X-Step-Up-Code). Nothing happens at maturity by itself. On approval, in one transaction: the principal is unlocked for the investor, the buffer goes to ${BRAND.company} (never to the investor), and the unrecovered ${BRAND.companyWord} advance is cleared: \`advanceDeduction\` of it (0 to the amount outstanding, with a reason) is taken out of the principal and the rest is written off. The investor's amount due is the principal less the deduction. 409 with a plain message when the investment has not matured, a settlement exists, or a profit period is missing; 422 when the deduction is too large or has no reason.`,
        security: [bearerAuth],
        requestParams: { path: investmentIdParamsSchema },
        requestBody: { required: false, content: { "application/json": { schema: raiseSettlementSchema } } },
        responses: { "201": json("The settlement, waiting for approval (or settled at once when the super admin raised it)", raiseSettlementResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not matured, already settled or waiting, or a profit period is missing"), "422": validationFailed },
      }),
    },
    "/admin/maturity/investments/{id}/withdrawals": {
      post: op({
        tags: ["Admin Withdrawals"],
        summary: "Raise a withdrawal of a settled investment's principal",
        description:
          "role: finance_admin | admin | super_admin raise; admin | super_admin approve, never the one who raised it (the super admin may act alone with a fresh authenticator code in X-Step-Up-Code). Pays out everything left of the amount due, after any part set aside for a reinvestment; an `amount`, if sent, must equal it. Needs a settled investment and the investor's payout account to be complete and accepted by the bank network (422 `WITHDRAWAL_DESTINATION_NOT_READY` otherwise). On approval the money is set aside and the transfer is sent by the same sender as refunds and payouts, to the account as it is just before sending; the ledger follows the transfer. Profit is never withdrawn here.",
        security: [bearerAuth],
        requestParams: { path: investmentIdParamsSchema },
        requestBody: { required: false, content: { "application/json": { schema: raiseWithdrawalSchema } } },
        responses: { "201": json("The withdrawal, waiting for approval (or approved at once when the super admin raised it)", raiseWithdrawalResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not settled, nothing left, or already in progress"), "422": validationFailed },
      }),
    },
    "/admin/withdrawals": {
      get: op({
        tags: ["Admin Withdrawals"],
        summary: "Withdrawals of settled investments",
        description: "role: finance_admin | admin | super_admin. Newest first. `needsAttention=true` is the failed and held ones; the dashboard's count is the size of that list.",
        security: [bearerAuth],
        requestParams: { query: listWithdrawalsQuerySchema },
        responses: { "200": json("A page of withdrawals", listWithdrawalsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/withdrawals/{id}": {
      get: op({
        tags: ["Admin Withdrawals"],
        summary: "One withdrawal",
        description: "role: finance_admin | admin | super_admin. Shows what the approver was shown of the destination (the account, when it last changed, the last four characters) and where the money would go right now, masked.",
        security: [bearerAuth],
        requestParams: { path: withdrawalIdParamsSchema },
        responses: { "200": json("The withdrawal", withdrawalResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/withdrawals/{id}/hold": {
      post: op({
        tags: ["Admin Withdrawals"],
        summary: "Hold an approved withdrawal that has not been sent",
        description: "role: finance_admin | admin | super_admin. Two things are required: `investorReason`, picked from a fixed list, which is the only thing the investor is told (plain text in their maturity view; never the note, who held it or why), and a `note` for staff. Its queued transfer is taken out of the queue, only while nobody is sending it (409 otherwise). The money stays set aside. Releasing clears what the investor was told.",
        security: [bearerAuth],
        requestParams: { path: withdrawalIdParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: holdWithdrawalSchema } } },
        responses: { "200": json("The held withdrawal", withdrawalResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not approved, or being sent"), "422": validationFailed },
      }),
    },
    "/admin/withdrawals/{id}/release": {
      post: op({
        tags: ["Admin Withdrawals"],
        summary: "Release a held withdrawal",
        description:
          "role: finance_admin | admin | super_admin. A note is required. The cause is looked at again now and nothing is released while it stands (409, with the reason). A withdrawal the bank sent back is released only after the investor's bank details pass a fresh check with the bank network (503 `BANK_CHECK_UNAVAILABLE` if it cannot be reached). A change to the bank details after approval cannot be released: cancel it and raise a new one. Queues a new transfer.",
        security: [bearerAuth],
        requestParams: { path: withdrawalIdParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: noteSchema } } },
        responses: { "200": json("The released withdrawal", withdrawalResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not held, or the cause still stands"), "422": validationFailed, "503": errorResponse("The bank network could not be reached") },
      }),
    },
    "/admin/withdrawals/{id}/retry": {
      post: op({
        tags: ["Admin Withdrawals"],
        summary: "Send a failed withdrawal's transfer again",
        description: "role: finance_admin | admin | super_admin. Same destination and amount; the check before sending still applies. Never automatic.",
        security: [bearerAuth],
        requestParams: { path: withdrawalIdParamsSchema },
        responses: { "200": json("The withdrawal", withdrawalResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Only a failed withdrawal can be retried"), "422": validationFailed },
      }),
    },
    "/admin/withdrawals/{id}/cancel": {
      post: op({
        tags: ["Admin Withdrawals"],
        summary: "Cancel a failed or held withdrawal",
        description: "role: finance_admin | admin | super_admin. A note is required. The money set aside goes back to the investor's withdrawable balance and a new withdrawal can be raised. Refused while its transfer is still queued or with the bank (409).",
        security: [bearerAuth],
        requestParams: { path: withdrawalIdParamsSchema },
        requestBody: { required: true, content: { "application/json": { schema: noteSchema } } },
        responses: { "200": json("The cancelled withdrawal", withdrawalResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Only a failed or held withdrawal can be cancelled"), "422": validationFailed },
      }),
    },
    "/admin/maturity/settlements/{id}": {
      get: op({
        tags: ["Admin Maturity"],
        summary: "One settlement, with every figure",
        description: "role: finance_admin | admin | super_admin. Includes the buffer, the advance and the deduction reason: admin-only data, never in an investor response.",
        security: [bearerAuth],
        requestParams: { path: settlementIdParamsSchema },
        responses: { "200": json("The settlement", settlementResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
  };
}
