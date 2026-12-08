import type { ZodOpenApiOperationObject } from "zod-openapi";
import {
  channelSwitchBodySchema,
  channelSwitchResponseSchema,
  investmentIdParamSchema,
  manualPaidBulkBodySchema,
  manualPaymentRaisedResponseSchema,
  manualRecordRaisedResponseSchema,
  manualPaidSingleBodySchema,
  manualPaymentBodySchema,
  manualPaymentOptionsQuerySchema,
  manualPaymentOptionsResponseSchema,
  manualQueueQuerySchema,
  manualQueueResponseSchema,
  manualReturnBodySchema,
  outboundRailSettingsSchema,
  paymentIdParamSchema,
  recentAccountsResponseSchema,
  revealedDestinationResponseSchema,
  setOutboundRailSchema,
} from "../payments/manualSchema";

// Money in and out by hand, and how outgoing payments are made (payments/manualPaid.ts, manualPayIn.ts, channel.ts, channelSwitch.ts, manualQueue.ts).

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: unknown;
  forbidden: unknown;
  notFound: unknown;
  validationFailed: unknown;
  errorResponse: (description: string) => unknown;
}

const TAG = "Payments Admin";
const ROLES = "role: finance_admin | admin | super_admin to raise; admin | super_admin, not the person who raised it, to confirm (the super admin acts alone, at once, with a fresh authenticator code in X-Step-Up-Code).";

export function manualPaymentPaths(s: Shared) {
  const { op, bearerAuth } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } });
  const base = { "401": s.notAuthenticated, "403": s.forbidden } as Record<string, unknown>;
  const responses = (ok: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...ok, ...base, ...extra }) as ZodOpenApiOperationObject["responses"];

  return {
    "/admin/payments/settings": {
      get: op({
        tags: [TAG],
        summary: "How outgoing payments are made: the default rail and whether Airwallex is connected",
        description: "Role: finance_admin | admin | super_admin. `outboundRail.effective` is what a payment created now gets (always 'manual' when this server has no Airwallex). `sendingEnabled` is the payout kill switch, which stops only the automatic sender: recording a payment paid by hand is never blocked by it.",
        security: [bearerAuth],
        responses: responses({ "200": json("Settings", outboundRailSettingsSchema) }),
      }),
    },
    "/admin/payments/settings/outbound-rail": {
      put: op({
        tags: [TAG],
        summary: "Set the default outbound rail (super admin only)",
        description: "Role: super_admin, with a fresh authenticator code in X-Step-Up-Code. Body { rail: 'airwallex' | 'manual', reason }. The default is copied onto each outgoing payment when it is created, so changing it never rewrites a payment that already exists. Audited, and the payments admins and the security alert list are emailed. 409 AIRWALLEX_NOT_CONNECTED when asking for 'airwallex' on a server with no Airwallex.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: setOutboundRailSchema } } },
        responses: responses({ "200": json("The new settings", outboundRailSettingsSchema) }, { "409": s.errorResponse("Airwallex is not connected on this server"), "422": s.validationFailed }),
      }),
    },
    "/admin/payments/manual-queue": {
      get: op({
        tags: [TAG],
        summary: "Outgoing payments on the manual rail, and where each stands",
        description: "Role: finance_admin | admin | super_admin. state: to_record (approved, nobody has recorded it), awaiting_confirmation (a record waits for a second administrator), recorded, returned (recorded as paid, then sent back by the bank). Oldest first.",
        security: [bearerAuth],
        requestParams: { query: manualQueueQuerySchema },
        responses: responses({ "200": json("The queue", manualQueueResponseSchema) }, { "422": s.validationFailed }),
      }),
    },
    "/admin/payments/manual-accounts": {
      get: op({
        tags: [TAG],
        summary: "Accounts typed before in manual records (suggestions for the free-text fields)",
        description: "Role: finance_admin | admin | super_admin.",
        security: [bearerAuth],
        responses: responses({ "200": json("Recently used", recentAccountsResponseSchema) }),
      }),
    },
    "/admin/payments/outbound/manual-paid": {
      post: op({
        tags: [TAG],
        summary: "Record that outgoing payments were paid by hand (one request for several payouts or commission payments)",
        description: `Raises ONE approval request covering the listed payments (${ROLES}) and returns it (201). One kind per request: payouts with payouts, commission payments with commission payments; a refund or a withdrawal alone. Each item has its own paid date, sending account, reference and fee. Every payment must already be on the manual rail (POST /admin/payments/outbound/{paymentId}/pay-manually, or the default rail). On confirmation each is booked exactly as if the bank network had delivered it (the same ledger entries, status, documents and notices), with the date entered as its paid date.`,
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: manualPaidBulkBodySchema } } },
        responses: responses({ "201": json("Raised (or, for the super admin, done)", manualRecordRaisedResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("A payment is not on the manual rail (PAYMENT_NOT_MANUAL), already has a record waiting (MANUAL_RECORD_PENDING), is already sent or settled, or is no longer approved"), "422": s.validationFailed }),
      }),
    },
    "/admin/payments/outbound/{paymentId}/manual-paid": {
      post: op({
        tags: [TAG],
        summary: "Record that one outgoing payment was paid by hand",
        description: `The same as the request for several, for one payment (${ROLES}). Body: { paidOn, sendingAccount, bankReference?, fee?, note? }.`,
        security: [bearerAuth],
        requestParams: { path: paymentIdParamSchema },
        requestBody: { content: { "application/json": { schema: manualPaidSingleBodySchema } } },
        responses: responses({ "201": json("Raised (or, for the super admin, done)", manualRecordRaisedResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Not on the manual rail, already recorded or waiting, already sent or settled, or no longer approved"), "422": s.validationFailed }),
      }),
    },
    "/admin/payments/outbound/{paymentId}/manual-returned": {
      post: op({
        tags: [TAG],
        summary: "Record that the bank sent a payment that was paid by hand back",
        description: `Raises a request (${ROLES}) that, once confirmed, reverses what the payment booked and puts its payout line, withdrawal, refund or commission payment back so it can be paid again as a new payment, exactly as for a transfer the bank network returned. Only for a payment recorded as paid by hand. Body: { returnedOn, bankReference?, note? }.`,
        security: [bearerAuth],
        requestParams: { path: paymentIdParamSchema },
        requestBody: { content: { "application/json": { schema: manualReturnBodySchema } } },
        responses: responses({ "201": json("Raised (or, for the super admin, done)", manualRecordRaisedResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Not a payment recorded as paid by hand, or a record is already waiting"), "422": s.validationFailed }),
      }),
    },
    "/admin/payments/outbound/{paymentId}/pay-manually": {
      post: op({
        tags: [TAG],
        summary: "Pay this one manually instead of through the bank network",
        description: "Role: finance_admin | admin | super_admin. Moves nothing and posts nothing: the payment stops being sent by the system and waits to be recorded as paid. Allowed only while nothing of it can be at Airwallex: it has not been sent or settled, and if a send was ever attempted Airwallex is asked and must hold no live transfer for it (it is refused, never guessed, if Airwallex cannot be asked: 503 AIRWALLEX_CHECK_FAILED). Otherwise 409 ALREADY_WITH_AIRWALLEX. Allowed while payout sending is switched off. Body: { reason? }.",
        security: [bearerAuth],
        requestParams: { path: paymentIdParamSchema },
        requestBody: { content: { "application/json": { schema: channelSwitchBodySchema } } },
        responses: responses({ "200": json("Moved (or already manual)", channelSwitchResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Airwallex already has it, it is being sent, or a manual record for it is waiting"), "503": s.errorResponse("Airwallex could not be asked"), "422": s.validationFailed }),
      }),
    },
    "/admin/payments/outbound/{paymentId}/reveal-destination": {
      post: op({
        tags: [TAG],
        summary: "Show the whole destination account of a payment that is to be paid by hand",
        description:
          "Role: finance_admin | admin | super_admin, and EVERY role needs a fresh 6-digit authenticator code in X-Step-Up-Code (missing: 403 STEP_UP_REQUIRED; wrong or already used: 403 STEP_UP_INVALID). The one place a whole account number or IBAN of an investor or agent is returned. Only for an outbound payment on the manual rail that is still waiting to be recorded as paid (state to_record), and only while it could still be recorded now (still approved, the person still qualifies, the account is the one the approver saw): otherwise 409 with a plain reason. Each administrator may ask 20 times an hour (429 with Retry-After; every attempt counts). Audited with ids only. The response is no-store: show it for hideAfterSeconds (about a minute), then hide it; never store, print or log it.",
        security: [bearerAuth],
        requestParams: { path: paymentIdParamSchema },
        responses: responses({ "200": json("The destination", revealedDestinationResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Not on the manual rail, already recorded or waiting, or cannot be paid now"), "429": s.errorResponse("Too many looks this hour") }),
      }),
    },
    "/admin/payments/outbound/{paymentId}/use-airwallex": {
      post: op({
        tags: [TAG],
        summary: "Send this one through the bank network after all",
        description: "Role: finance_admin | admin | super_admin. Only while nothing has been recorded or is waiting for it, and only on a server connected to Airwallex.",
        security: [bearerAuth],
        requestParams: { path: paymentIdParamSchema },
        responses: responses({ "200": json("Moved (or already on Airwallex)", channelSwitchResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Already recorded as paid by hand, a record is waiting, or Airwallex is not connected") }),
      }),
    },
    "/admin/investments/{id}/manual-payment/options": {
      get: op({
        tags: ["Admin Investments"],
        summary: "What stops a manual payment record on this investment, and the receiving accounts to pick from",
        description: "Role: finance_admin | admin | super_admin. `blockers` are reasons a record cannot be raised now (OPEN_AIRWALLEX_RECONCILIATION: match the deposit that arrived through the bank network instead). `warnings` stop nothing (AIRWALLEX_DEPOSIT_SAME_AMOUNT, given the optional ?amount=). `receivingAccounts` are the account the investor was shown and the package's own, by label only.",
        security: [bearerAuth],
        requestParams: { path: investmentIdParamSchema, query: manualPaymentOptionsQuerySchema },
        responses: responses({ "200": json("Options", manualPaymentOptionsResponseSchema) }, { "404": s.notFound, "422": s.validationFailed }),
      }),
    },
    "/admin/investments/{id}/manual-payment": {
      post: op({
        tags: ["Admin Investments"],
        summary: "Record a payment received outside the bank network (manual)",
        description: `Raises an 'investment:record_manual_payment' approval request (${ROLES}) and returns it (201) with any warnings. Body: { amount, receivedOn, receivingAccount, bankReference?, note? }. Allowed while the investment is docs_signed, pending_funding or funding_shortfall. On confirmation it is booked exactly like a deposit that arrived through the bank network (shortfall and overpayment rules included) and the investment goes on to its activation approval. Refused with 409 OPEN_AIRWALLEX_RECONCILIATION while a deposit that arrived through the bank network is waiting to be matched to the investment.`,
        security: [bearerAuth],
        requestParams: { path: investmentIdParamSchema },
        requestBody: { content: { "application/json": { schema: manualPaymentBodySchema } } },
        responses: responses({ "201": json("Raised (or, for the super admin, done)", manualPaymentRaisedResponseSchema) }, { "404": s.notFound, "409": s.errorResponse("Not waiting for a payment, an open deposit from the bank network, or a record already waiting"), "422": s.validationFailed }),
      }),
    },
  };
}
