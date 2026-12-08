import type { ZodOpenApiOperationObject } from "zod-openapi";
import {
  buildBatchResponseSchema,
  holdLineSchema,
  idParamSchema,
  listBatchesQuerySchema,
  listLinesQuerySchema,
  listWaitingQuerySchema,
  payoutBatchDetailResponseSchema,
  payoutBatchListResponseSchema,
  payoutLineListResponseSchema,
  payoutLineResponseSchema,
  payoutSettingsResponseSchema,
  raiseBatchResponseSchema,
  raiseBatchSchema,
  releaseLineSchema,
  requeueLineSchema,
  setMinimumPayoutSchema,
  setSendingSchema,
  waitingResponseSchema,
} from "../payouts/adminSchema";

// The payout endpoints (admin only). Built with the same shared pieces as document.ts, passed in so this file
// stays a plain list of operations.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: unknown;
  forbidden: unknown;
  notFound: unknown;
  validationFailed: unknown;
  errorResponse: (description: string) => unknown;
}

const TAG = "Admin Payouts";

const approvalNote =
  "A batch is approved through the generic approvals endpoints (maker != checker: an admin or the super admin who is not the person who raised it decides; the super admin's own raise is approved at once). Approving makes each payable line due (accrued -> payable in the ledger) and queues one bank transfer per line; nothing is sent in that instant. A background sender then sends each transfer within about fifteen seconds, after checking the investor's bank details once more: a line whose details changed since the approver saw them, or are no longer valid, is held and not sent.";

export function payoutsAdminPaths(s: Shared) {
  const { op, bearerAuth } = s;
  const responses = (ok: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ ...ok, "401": s.notAuthenticated, "403": s.forbidden, ...extra }) as ZodOpenApiOperationObject["responses"];
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } });

  return {
    "/admin/payouts/settings": {
      get: op({
        tags: [TAG],
        summary: "The payout settings",
        description: "role: finance_admin | admin | super_admin. The minimum payout (50.00 until changed) and whether sending is switched on (on outside production, off in production until the super admin turns it on), with who last changed them and whether each is still the default.",
        security: [bearerAuth],
        responses: responses({ "200": json("The settings", payoutSettingsResponseSchema) }),
      }),
    },
    "/admin/payouts/settings/minimum": {
      patch: op({
        tags: [TAG],
        summary: "Change the minimum payout",
        description: "role: admin | super_admin. Below this amount a payout rolls into the investor's next one (a final payout is always paid). Applies to the next build; audited with the old and new figure and emailed to every payments admin, naming who changed it.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: setMinimumPayoutSchema } } },
        responses: responses({ "200": json("The settings", payoutSettingsResponseSchema) }, { "422": s.validationFailed }),
      }),
    },
    "/admin/payouts/settings/sending": {
      put: op({
        tags: [TAG],
        summary: "Switch sending payouts on or off",
        description: "role: super_admin ONLY. While off, approved payouts stay approved and unsent: nothing is claimed or sent (and an admin's retry does not send either), and the dashboard says so. Money already sent is unaffected. A reason is required; audited and emailed to every payments admin, naming who changed it.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: setSendingSchema } } },
        responses: responses({ "200": json("The settings", payoutSettingsResponseSchema) }, { "422": s.validationFailed }),
      }),
    },
    "/admin/payouts/batches/build": {
      post: op({
        tags: [TAG],
        summary: "Build payout lines now",
        description:
          "role: finance_admin | admin | super_admin. The same build the daily job runs, as of TODAY (there is no way to give a date): every active or matured investment whose payout is due and covered by published profit periods gets one line in the single open draft batch (created if none). A line that cannot be sent is built held, with the reason. Amounts under the minimum payout roll over and build nothing; investments with no covering profit period are counted as waiting. Safe to run any number of times. Nothing is raised or approved.",
        security: [bearerAuth],
        responses: responses({ "200": json("The draft batch after the run", buildBatchResponseSchema) }),
      }),
    },
    "/admin/payouts/batches": {
      get: op({
        tags: [TAG],
        summary: "List payout batches",
        description: "role: finance_admin | admin | super_admin. Newest first; filter by status. Each batch shows how many lines are in each status and the payable and held totals. A rejected batch is settled (its lines released) when this is read.",
        security: [bearerAuth],
        requestParams: { query: listBatchesQuerySchema },
        responses: responses({ "200": json("A page of batches", payoutBatchListResponseSchema) }, { "422": s.validationFailed }),
      }),
    },
    "/admin/payouts/batches/{id}": {
      get: op({
        tags: [TAG],
        summary: "One batch with every line",
        description: "role: finance_admin | admin | super_admin. Every line, including held ones with their reason: the investor, the amount (gross, tax withheld, net), what it covers, and where it goes (holder, bank and the last four characters of the account, never the whole number) with when the investor last changed those details and whether they changed again since the approver was shown them.",
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        responses: responses({ "200": json("The batch", payoutBatchDetailResponseSchema) }, { "404": s.notFound }),
      }),
    },
    "/admin/payouts/batches/{id}/raise": {
      post: op({
        tags: [TAG],
        summary: "Raise the draft batch for approval",
        description: `role: finance_admin | admin | super_admin. Re-checks every payable line (a line that can no longer be sent is held now) and freezes the batch: it and its lines can no longer change, held lines stay out of the decision, and an approver can still hold a line. 409 BATCH_HAS_NO_PAYABLE_LINES when everything is held. ${approvalNote}`,
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        requestBody: { content: { "application/json": { schema: raiseBatchSchema } } },
        responses: responses({ "201": json("The batch and its approval request", raiseBatchResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Not a draft, or nothing in it can be paid"), "422": s.validationFailed }),
      }),
    },
    "/admin/payouts/waiting": {
      get: op({
        tags: [TAG],
        summary: "Investments whose payout cannot be built yet",
        description:
          "role: finance_admin | admin | super_admin. As of today. reason=waiting_for_period: a payout is due but no published, fully applied profit period covers every day of its window (firstUncoveredDay says which day to enter a period for; `packages` groups them by package). reason=below_minimum: the credited amount is under the minimum payout, so it rolls into the next payout. The dashboard's investments_waiting_for_profit_period count is this list's `total` for reason=waiting_for_period.",
        security: [bearerAuth],
        requestParams: { query: listWaitingQuerySchema },
        responses: responses({ "200": json("A page of investments", waitingResponseSchema) }, { "422": s.validationFailed }),
      }),
    },
    "/admin/payouts": {
      get: op({
        tags: [TAG],
        summary: "List payout lines",
        description: "role: finance_admin | admin | super_admin | compliance_admin. Filter by status, held reason, batch, investment or the investor's RFID; needsAttention=true is the failed payouts and the ones the bank returned that nobody has released. Newest first.",
        security: [bearerAuth],
        requestParams: { query: listLinesQuerySchema },
        responses: responses({ "200": json("A page of lines", payoutLineListResponseSchema) }, { "422": s.validationFailed }),
      }),
    },
    "/admin/payouts/{id}": {
      get: op({
        tags: [TAG],
        summary: "One payout line",
        description: "role: finance_admin | admin | super_admin | compliance_admin. The line with the credits it pays, where it goes (masked), why it is held, and its transfer's state and failure reason.",
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        responses: responses({ "200": json("The line", payoutLineResponseSchema) }, { "404": s.notFound }),
      }),
    },
    "/admin/payouts/{id}/hold": {
      post: op({
        tags: [TAG],
        summary: "Hold a payout",
        description: "role: finance_admin | admin | super_admin | compliance_admin. Stops a line that has not been sent: in a draft, in a batch waiting for approval (the approver's hold does not make the request stale) or approved and queued (its transfer is cancelled, and only while nobody is sending it; otherwise 409). Two things are required: `investorReason`, picked from a fixed list, which is the only thing the investor is told (plain text as `holdMessage` on their next payout; never the note, who held it or why), and a `note` for staff, audited. Releasing clears what the investor was told. Nothing moves in the ledger; what was made payable stays owed.",
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        requestBody: { content: { "application/json": { schema: holdLineSchema } } },
        responses: responses({ "200": json("The line", payoutLineResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Already held, already sent, or being sent right now"), "422": s.validationFailed }),
      }),
    },
    "/admin/payouts/{id}/release": {
      post: op({
        tags: [TAG],
        summary: "Release a hold a person must lift",
        description: "role: finance_admin | admin | super_admin | compliance_admin. For an administrator's hold, or a payout the bank returned. The line then waits, unattached, for the next batch, whose approver sees it and where it would go: releasing sends nothing. Refused while its batch is waiting for approval, and for holds that clear themselves (bank details, compliance, and so on). A note is required and audited.",
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        requestBody: { content: { "application/json": { schema: releaseLineSchema } } },
        responses: responses({ "200": json("The line", payoutLineResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Not held, clears itself, or its batch is waiting for approval"), "422": s.validationFailed }),
      }),
    },
    "/admin/payouts/{id}/retry": {
      post: op({
        tags: [TAG],
        summary: "Retry a failed payout",
        description: "role: finance_admin | admin | super_admin. Only for a payout whose transfer failed. Sends the same payment again to the account it was approved for (the check made just before sending still applies and may hold it instead); it can never send twice, because the transfer carries a fixed request id and the earlier one is looked up first. Never done automatically. While sending is switched off the line returns to approved and waits.",
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        responses: responses({ "200": json("The line after the attempt", payoutLineResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Not a failed payout") }),
      }),
    },
    "/admin/payouts/{id}/requeue": {
      post: op({
        tags: [TAG],
        summary: "Give up on a failed transfer and wait for the next batch",
        description: "role: finance_admin | admin | super_admin. Only for a failed payout. The line goes back to waiting, unattached, for the next batch (a new approval); what was made payable stays owed. A note is required and audited.",
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        requestBody: { content: { "application/json": { schema: requeueLineSchema } } },
        responses: responses({ "200": json("The line", payoutLineResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Not a failed payout"), "422": s.validationFailed }),
      }),
    },
  };
}
