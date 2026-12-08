/**
 * Dev-only: builds monthly statements and reports to look at on the admin and investor screens: last month's batch left pending approval, an earlier
 * month's batch already approved with one corrected statement, and one on-demand report of every kind (seed-compliance-admin@ asks for the KYC one). All through the real services, for
 * the seeded investors only. See scripts/lib/statementScenarios.ts for exactly what is built.
 *
 * Usage:
 *   npm run dev:seed-statement-scenarios
 *
 * Needs: the dev seed accounts (npm run dev:seed-test-accounts) and investments that were running in past months (npm run dev:seed-maturity-scenarios,
 * dev:seed-agent-scenarios), plus the local Postgres, Redis and MinIO. Refuses unless NODE_ENV is exactly "development" and DATABASE_URL is the local
 * dev database. Re-running builds only what is missing. Prints no secret.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertStatementSeedAllowed } from "./lib/statementScenarios";

async function main() {
  assertStatementSeedAllowed(process.env);

  // Loaded only after the guard has passed, so a refused run never opens a connection.
  const { seedStatementScenarios } = await import("./lib/statementScenarios");
  const { closeConnections } = await import("./lib/publishCoveringPeriod");
  try {
    const r = await seedStatementScenarios({ log: (line) => console.log(line) });
    console.log("\n=== Monthly statements and reports (development) ===");
    for (const [label, b] of [["Pending approval", r.pending], ["Approved", r.approved]] as const) {
      console.log(`${label.padEnd(17)} ${b.month}  ${b.outcome.padEnd(16)} ${(b.reference ?? "-").padEnd(14)} ${(b.status ?? "-").padEnd(17)} ${b.statements} statement${b.statements === 1 ? "" : "s"}${b.note ? `  - ${b.note}` : ""}`);
    }
    console.log(`${"Correction".padEnd(17)} ${r.correction.outcome.padEnd(16)} ${(r.correction.reference ?? "-").padEnd(14)} ${r.correction.status ?? "-"}${r.correction.note ? `  - ${r.correction.note}` : ""}`);
    for (const rep of r.reports) console.log(`Report ${rep.kind.padEnd(22)} ${rep.outcome.padEnd(15)} ${rep.reference}  ${rep.status}`);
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
