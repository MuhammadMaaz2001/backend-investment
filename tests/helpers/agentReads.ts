/**
 * The agent reads tests/agents/agent-visibility.test.ts calls for real and scans (keys and values) for anything beyond an investor's name,
 * country and stage - and, pending the board, for any rate, tier or the capital a commission was worked out on (baseAmount).
 *
 * tests/security/route-inventory.test.ts holds every mounted `GET /agent/...` route to this list: a new agent read that is not scanned fails
 * there, by name. The agent's own profile, bank account and bell are their own data and are left out (AGENT_OWN_DATA_PREFIXES).
 */
export const AGENT_SCANNED_READS = [
  "GET /agent/dashboard",
  "GET /agent/pipeline",
  "GET /agent/investors",
  "GET /agent/investors/:id",
  "GET /agent/commissions",
  "GET /agent/commissions/:id",
  "GET /agent/debts",
  "GET /agent/notes",
  "GET /agent/payments",
  "GET /agent/payments/:id",
] as const;

export const AGENT_OWN_DATA_PREFIXES = ["/agent/me", "/agent/bank-account", "/agent/notifications"] as const;

/**
 * The ONLY money figures an agent may see: their own commission and what their payments and debts came to, by response path (`[]` = each element
 * of an array). Any other amount or capital figure in any /agent response - their own profile included - fails tests/agents/agent-visibility.test.ts:
 * statically (a money-like property name in the OpenAPI) and at run time (a decimal value in the real response). Pending the board, no capital: with
 * one or two investors a total gives each investment's amount away.
 */
const PAYMENT_FIGURES = ["commissionAmount", "offsetAmount", "grossAmount", "taxWithheld", "netAmount"] as const;
export const AGENT_OWN_MONEY_FIELDS: Record<string, readonly string[]> = {
  "GET /agent/dashboard": ["commission.accrued", "commission.pendingApproval", "commission.approved", "commission.paid", "commission.clawedBack", "owedBack"],
  "GET /agent/investors/:id": ["commissions[].amount"],
  "GET /agent/commissions": ["commissions[].amount"],
  "GET /agent/commissions/:id": ["commission.amount"],
  "GET /agent/debts": ["debts[].amount", "debts[].recoveredAmount", "debts[].outstanding"],
  "GET /agent/payments": PAYMENT_FIGURES.map((f) => `payments[].${f}`),
  "GET /agent/payments/:id": PAYMENT_FIGURES.map((f) => `payment.${f}`),
};
