import { assertLocalDatabaseUrl } from "./localDbGuard";
import { isAirwallexSandboxHost } from "../../src/config/airwallexEnvironment";

/**
 * The testable core of scripts/dev-build-payout-batch.ts, the ONLY place a clock override exists for payouts.
 * With real dates nothing in the dev database is due until a calendar period has ended, so this builds a payout
 * batch "as of" a day you give. It is not reachable through the API (no endpoint takes a date) and it refuses
 * to run anywhere but local development: not production, only the local dev database, only against an Airwallex
 * sandbox host (the transfers a batch leads to can only ever be sandbox ones).
 */
export function assertPayoutBuildAsOfAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string; AIRWALLEX_BASE_URL?: string }): void {
  if ((env.NODE_ENV ?? "").toLowerCase() === "production") {
    throw new Error("[build-payout-batch] Refusing to run with NODE_ENV=production. Building a batch as of another day is for local development only.");
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
  if (!env.AIRWALLEX_BASE_URL) throw new Error("[build-payout-batch] AIRWALLEX_BASE_URL is not set. It must be an Airwallex sandbox host.");
  if (!isAirwallexSandboxHost(env.AIRWALLEX_BASE_URL)) {
    throw new Error("[build-payout-batch] Refusing to run: AIRWALLEX_BASE_URL is not an Airwallex sandbox host.");
  }
}

/** Reads --as-of YYYY-MM-DD (required) into a UTC date. */
export function parseAsOf(argv: string[]): Date {
  const at = argv.indexOf("--as-of");
  const value = at >= 0 ? argv[at + 1] : undefined;
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new Error("--as-of YYYY-MM-DD is required (the day to build the batch as of, e.g. --as-of 2027-01-01).");
  }
  return new Date(`${value}T00:00:00Z`);
}
