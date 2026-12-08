/**
 * Dev-only: creates the local test accounts (one approved investor with a complete UK bank account,
 * and one MFA-enrolled admin per admin role) so browser checks and Airwallex-sandbox refunds/payouts can
 * run end to end without a real person signing in. See CLAUDE.md for the account list (never the secrets).
 *
 * Usage:
 *   DEV_SEED_PASSWORD=<12+ chars> DEV_SEED_TOTP_SECRET=<base32, 16+ chars> npm run dev:seed-test-accounts
 *
 * Refuses to run unless DATABASE_URL is the local dev database and NODE_ENV is not production. Only
 * creates accounts that do not exist yet — it never changes an existing account's password, MFA secret
 * or roles — and prints no secrets. Re-running is safe. The one thing it may do to an account that exists
 * is finish the seeded investor's own bank account, when that account is provably the seed's and
 * untouched (scripts/lib/seedTestAccounts.ts). The seeded bank account is validated through Airwallex's
 * SANDBOX (never any other host; saved not-yet-validated when it cannot be reached).
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertDevSeedAllowed, readSeedSecrets } from "./lib/devSeedGuard";

const SANDBOX_HOSTS = new Set(["api.sandbox.airwallex.com", "api-demo.airwallex.com"]);

function airwallexHostIsSandbox(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return SANDBOX_HOSTS.has(new URL(raw).hostname);
  } catch {
    return false;
  }
}

async function main() {
  assertDevSeedAllowed(process.env);
  const secrets = readSeedSecrets(process.env);

  // Loaded only after the guard has passed, so a refused run never opens a database connection.
  const { seedTestAccounts } = await import("./lib/seedTestAccounts");
  const { checkWithAirwallex } = await import("../src/investors/bank/airwallexCheck");
  // Only the Airwallex sandbox is ever asked. Any other host (or none configured) counts as "could not be asked".
  const sandbox = airwallexHostIsSandbox(process.env.AIRWALLEX_BASE_URL);
  if (!sandbox) console.log("AIRWALLEX_BASE_URL is not the Airwallex sandbox, so the seeded bank account will not be validated.");
  const results = await seedTestAccounts(secrets, sandbox ? checkWithAirwallex : async () => ({ outcome: "unavailable" as const }));

  console.log("\n=== Dev test accounts ===");
  for (const r of results) {
    console.log(`${r.outcome.padEnd(15)} ${r.kind.padEnd(9)} ${r.email}  [${r.roles.join(", ")}]${r.note ? `  - ${r.note}` : ""}`);
  }
  console.log("\nPasswords and the authenticator secret are the DEV_SEED_* values you supplied; they are not shown here.\n");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
