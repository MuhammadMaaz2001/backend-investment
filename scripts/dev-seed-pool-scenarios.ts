/**
 * Dev-only: builds a pooled-investment situation to look at on the admin and investor screens: a placeholder pooling disclaimer (only if none is written),
 * three throwaway investors (pool-seed-N@example.test), a pooling-accepted investment each under the package minimum (two funded and waiting, one awaiting
 * its payment) and one pool made from them. All through the real services. See scripts/lib/poolScenarios.ts for exactly what is built.
 *
 * Usage:
 *   npm run dev:seed-pool-scenarios
 *
 * Needs: the dev seed accounts (npm run dev:seed-test-accounts), the active agreement template (npm run dev:esign-template), DEV_SEED_PASSWORD, and the
 * local Postgres, Redis and MinIO. Refuses unless NODE_ENV is exactly "development" and DATABASE_URL is the local dev database. Re-running builds only
 * what is missing. Prints no secret.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertPoolSeedAllowed, readSeedPassword } from "./lib/poolScenarios";

async function main() {
  assertPoolSeedAllowed(process.env);
  const password = readSeedPassword(process.env);

  // Loaded only after the guard has passed, so a refused run never opens a connection.
  const { seedPoolScenarios } = await import("./lib/poolScenarios");
  const { closeConnections } = await import("./lib/publishCoveringPeriod");
  try {
    const report = await seedPoolScenarios({ password, log: (line) => console.log(line) });
    console.log("\n=== Pooled investments (development) ===");
    console.log(`Pooling disclaimer: ${report.disclaimer.outcome === "authored" ? "wrote the dev placeholder (DEV TEST — not legal text)" : "already written, left as it is"} (version ${report.disclaimer.version})`);
    console.log(`Package: ${report.packageName}`);
    for (const r of report.investors) {
      console.log(`${r.investment.padEnd(15)} ${r.email.padEnd(30)} ${(r.internalRef ?? "-").padEnd(10)} ${r.principal.padStart(10)}  ${(r.status ?? "-").padEnd(18)} account ${r.account}, bank ${r.bank}${r.note ? `  - ${r.note}` : ""}`);
    }
    const p = report.pool;
    console.log(`Pool: ${p.outcome}${p.internalRef ? ` ${p.internalRef} (${p.status}, ${p.members} investments)` : ""}${p.note ? `  - ${p.note}` : ""}`);
    const waiting = report.investors.find((r) => r.status === "pending_funding");
    if (waiting?.internalRef) console.log(`\nTo make the pool ready: npm run dev:simulate-deposit -- --reference ${waiting.internalRef} --amount ${Number(waiting.principal)}`);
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
