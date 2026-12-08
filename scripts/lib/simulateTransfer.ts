import { assertLocalDatabaseUrl } from "./localDbGuard";
import { AIRWALLEX_SANDBOX_HOSTS } from "../../src/config/airwallexEnvironment";

/**
 * The testable core of scripts/dev-simulate-transfer.ts: what may run where, which sandbox calls move a
 * transfer to paid or failed, and in what order. It only ever calls Airwallex's sandbox; it never writes
 * to this backend's tables. The transfer's own record changes only when the payout.transfer.* webhook
 * Airwallex then sends reaches this backend and goes through the same handler as in production
 * (payments/outbound.ts's handleTransferEvent).
 */

// One list for the app and the scripts: config/airwallexEnvironment.ts.
export const SANDBOX_HOSTS = AIRWALLEX_SANDBOX_HOSTS;

/** Refuses anything but the local dev database, outside production, against an Airwallex sandbox host.
 * Returns the base URL without a trailing slash. Takes the environment as an argument so it can be proven
 * without touching process.env. */
export function assertTransferSimulationAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string; AIRWALLEX_BASE_URL?: string }): string {
  if ((env.NODE_ENV ?? "").toLowerCase() === "production") {
    throw new Error("[simulate-transfer] Refusing to run with NODE_ENV=production. Simulating a transfer is for local development only.");
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
  let host: string;
  try {
    host = new URL(env.AIRWALLEX_BASE_URL ?? "").hostname;
  } catch {
    throw new Error("[simulate-transfer] AIRWALLEX_BASE_URL is not set to a valid URL.");
  }
  if (!SANDBOX_HOSTS.has(host)) {
    throw new Error(`[simulate-transfer] Refusing to run against "${host}". Simulated transfers only ever go to the Airwallex sandbox (${[...SANDBOX_HOSTS].join(", ")}).`);
  }
  return (env.AIRWALLEX_BASE_URL as string).replace(/\/+$/, "");
}

// Airwallex only lets a transfer move to the next valid status, in this order.
const FORWARD_ORDER = ["SCHEDULED", "PROCESSING", "SENT", "PAID"] as const;
const DEAD = new Set(["FAILED", "CANCELLED", "REJECTED", "APPROVAL_REJECTED"]);

export type SimulatedOutcome = "paid" | "failed";

/** The statuses to step through, given where the transfer is now. */
export function planTransitions(current: string, target: SimulatedOutcome): string[] {
  const status = current.toUpperCase();
  if (target === "failed") {
    if (DEAD.has(status)) throw new Error(`The transfer has already ${status === "FAILED" ? "failed" : status.toLowerCase()}, so it cannot be failed.`);
    // Failing a transfer that is already PAID is how a bank return is simulated.
    return ["FAILED"];
  }
  if (DEAD.has(status)) throw new Error(`The transfer is ${status.toLowerCase()}, so it cannot be paid.`);
  const at = FORWARD_ORDER.indexOf(status as (typeof FORWARD_ORDER)[number]);
  if (at < 0) throw new Error(`The transfer is ${status.toLowerCase()}, which is not a state it can be settled from here (it may still need approval or funding in the sandbox).`);
  return FORWARD_ORDER.slice(at + 1) as unknown as string[];
}

export type AirwallexCall = (method: "GET" | "POST", path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

export interface SimulationStep {
  to: string;
  httpStatus: number;
}

/** Walks the transfer to `target` through the sandbox's simulation endpoint, one valid step at a time.
 * Stops at the first refusal and says what Airwallex answered. */
export async function simulateTransfer(
  call: AirwallexCall,
  input: { id: string; target: SimulatedOutcome; failureType?: string },
): Promise<{ startedAt: string; steps: SimulationStep[]; refused: { to: string; message: string } | null }> {
  const found = await call("GET", `/api/v1/transfers/${encodeURIComponent(input.id)}`);
  const startedAt = (found.body as { status?: string } | null)?.status;
  if (found.status !== 200 || !startedAt) throw new Error(`Airwallex has no transfer ${input.id} (HTTP ${found.status}).`);

  const steps: SimulationStep[] = [];
  for (const to of planTransitions(startedAt, input.target)) {
    const res = await call("POST", `/api/v1/simulation/transfers/${encodeURIComponent(input.id)}/transition`, {
      next_status: to,
      ...(to === "FAILED" ? { failure_type: input.failureType ?? "SYSTEM_ERROR" } : {}),
    });
    steps.push({ to, httpStatus: res.status });
    if (res.status >= 300) {
      const message = (res.body as { message?: string } | null)?.message ?? `HTTP ${res.status}`;
      return { startedAt, steps, refused: { to, message } };
    }
  }
  return { startedAt, steps, refused: null };
}
