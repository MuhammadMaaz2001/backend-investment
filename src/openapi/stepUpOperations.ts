/**
 * Every request on which the super admin acting alone must carry a fresh authenticator code in `X-Step-Up-Code` (approvals/directAction.ts,
 * security/stepUp.ts), written down once. openapi/document.ts adds the header to exactly these operations, and tests/openapi/step-up.test.ts
 * holds this list to the registered approval actions and to the document, so a new money action cannot reach the super admin's direct path without
 * its route being declared here (and so in the contract the frontends are generated from).
 *
 * Two kinds of route are on it:
 *   - a route that RAISES an approval for an action that moves money (the super admin's own request then runs at once), and the two routes that
 *     DECIDE one (`POST /admin/approvals/{id}/approve`, and the generic raise, which no production action uses);
 *   - a route that is the super admin's alone and acts without any approval, held to the same protection (writing off what an agent owes,
 *     creating an admin account with a password);
 *   - a permanent delete (deletion/): an admin needs no code, the super admin does.
 */

export type StepUpMethod = "post" | "put" | "delete";
export type StepUpOperation = readonly [path: string, method: StepUpMethod];

/** The routes that raise each registered action with `movesMoney: true` or `superAdminStepUp: true` (`entityType:action`); `approve` also executes any of them. */
export const STEP_UP_ACTION_ROUTES: Readonly<Record<string, readonly string[]>> = {
  "commission:send_batch": ["/admin/commissions/batches/{id}/raise"],
  "early_exit:settle": ["/admin/early-exits/{id}/settlement"],
  "investment:activate": ["/admin/approvals/{id}/approve"], // raised by the system when the money arrives; the super admin decides it
  "investment:activate_reinvestment": ["/admin/maturity/reinvestments/{newInvestmentId}/activate"],
  // Money paid or received by hand (payments/manualPaid.ts, manualPayIn.ts): the raise routes; the decision is the generic approve route.
  "investment:record_manual_payment": ["/admin/investments/{id}/manual-payment"],
  ...Object.fromEntries(
    ["commission", "payout", "refund", "withdrawal"].flatMap((kind) => [
      [`${kind}:record_manual_paid`, ["/admin/payments/outbound/manual-paid", "/admin/payments/outbound/{paymentId}/manual-paid"]],
      [`${kind}:record_manual_return`, ["/admin/payments/outbound/{paymentId}/manual-returned"]],
    ]),
  ),
  "investment_pool:activate": ["/admin/approvals/{id}/approve"],
  "kyc:approve_high_risk": ["/admin/compliance/{kycId}/decision"], // moves no money; the super admin approving a High-risk case alone is held to the same protection // raised by the system when the pool is ready; the super admin decides it
  "ledger_adjustment:post": ["/admin/ledger/corrections"],
  "maturity_settlement:settle": ["/admin/maturity/investments/{id}/settlement"],
  "payout_batch:send": ["/admin/payouts/batches/{id}/raise"],
  "profit_period:publish": ["/admin/profit-periods/{id}/raise"],
  "profit_period:reverse": ["/admin/profit-periods/{id}/reverse"],
  "reconciliation:manual_match": ["/admin/payments/reconciliations/{id}/resolve"],
  "reconciliation:unmatch": ["/admin/payments/reconciliations/{id}/unmatch"],
  "refund:send": ["/admin/refunds"],
  "withdrawal:send": ["/admin/maturity/investments/{id}/withdrawals"],
};

/** Routes that decide any pending request, or raise one generically, and so can run any of the actions above. */
export const STEP_UP_GENERIC_ROUTES: readonly string[] = ["/admin/approvals", "/admin/approvals/{id}/approve"];

/**
 * Super-admin-only routes that act alone without an approval and are held to the same protection: writing off what an agent owes, and creating
 * an account with a password (the code is required only when the account is an admin; for an investor or an agent the header is ignored).
 */
export const STEP_UP_DIRECT_ROUTES: readonly string[] = ["/admin/commissions/debts/{id}/write-off", "/admin/accounts", "/admin/payments/outbound/{paymentId}/reveal-destination"];

/** The permanent deletes (DELETE, not POST): the super admin's needs the code; an admin's does not. */
export const STEP_UP_DELETE_ROUTES: readonly string[] = [
  "/admin/admins/{id}",
  "/admin/agents/{id}",
  "/admin/categories/{id}",
  "/admin/esign/templates/{id}",
  "/admin/investments/{id}",
  "/admin/investors/{investorId}",
  "/admin/packages/{id}",
  "/admin/spvs/{id}",
];

/** The one PUT: the super admin changing the default outbound rail (payments/channel.ts) carries the code too. */
export const STEP_UP_DIRECT_PUT_ROUTES: readonly string[] = ["/admin/payments/settings/outbound-rail"];

const paths = new Set<string>([...Object.values(STEP_UP_ACTION_ROUTES).flat(), ...STEP_UP_GENERIC_ROUTES, ...STEP_UP_DIRECT_ROUTES]);

export const STEP_UP_OPERATIONS: readonly StepUpOperation[] = [
  ...[...paths].sort().map((path) => [path, "post"] as const),
  ...STEP_UP_DIRECT_PUT_ROUTES.map((path) => [path, "put"] as const),
  ...STEP_UP_DELETE_ROUTES.map((path) => [path, "delete"] as const),
];
