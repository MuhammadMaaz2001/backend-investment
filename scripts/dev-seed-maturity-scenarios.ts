/**
 * Dev-only: gives seed-investor@example.local one investment in each state the maturity screens need, by running the real services as of the
 * days each would really have happened (a moved clock), so the ledger balances and every status change has its event. See
 * scripts/lib/maturityScenarios.ts for what is built and why each scenario has its own dev package.
 *
 * Usage:
 *   npm run dev:seed-maturity-scenarios [-- --only maturing_soon,matured_awaiting_choice,matured_with_plan,active_early_exit]
 *
 * Needs: the dev seed accounts (npm run dev:seed-test-accounts), the active agreement template (npm run dev:esign-template), and the local
 * Postgres, Redis and MinIO. Refuses unless NODE_ENV is exactly "development" and DATABASE_URL is the local dev database. Re-running builds only
 * what is missing; a scenario that is already there is reported and left as it is. Prints no secret.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertMaturitySeedAllowed, SCENARIO_KEYS, type ScenarioKey } from "./lib/maturityScenarios";

function parseOnly(argv: string[]): ScenarioKey[] | undefined {
  const at = argv.indexOf("--only");
  if (at < 0) return undefined;
  const value = argv[at + 1];
  if (!value || value.startsWith("--")) throw new Error("--only needs a comma-separated list of scenarios.");
  const keys = value.split(",").map((k) => k.trim());
  const unknown = keys.filter((k) => !(SCENARIO_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) throw new Error(`Unknown scenario: ${unknown.join(", ")}. Choose from ${SCENARIO_KEYS.join(", ")}.`);
  return keys as ScenarioKey[];
}

async function main() {
  assertMaturitySeedAllowed(process.env);
  const only = parseOnly(process.argv.slice(2));

  // Loaded only after the guard has passed, so a refused run never opens a connection.
  const { seedMaturityScenarios } = await import("./lib/maturityScenarios");
  const { closeConnections } = await import("./lib/publishCoveringPeriod");
  try {
    const reports = await seedMaturityScenarios({ only, log: (line) => console.log(line) });
    console.log("\n=== Maturity scenarios for seed-investor@example.local ===");
    for (const r of reports) {
      console.log(`${r.outcome.padEnd(13)} ${r.key.padEnd(24)} ${(r.internalRef ?? "-").padEnd(10)} ${(r.status ?? "-").padEnd(10)} ${r.startDate ?? "-"} -> ${r.maturityDate ?? "-"}${r.note ? `  - ${r.note}` : ""}`);
    }
    console.log("");
  } finally {
    await closeConnections();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
