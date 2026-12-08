/**
 * Dev-only: builds "[Dev seed] Performance demo", a package whose investor page shows a published 2025 historical performance figure: six throwaway
 * investors (perf-demo-N@example.test) invested and activated in January-February 2025, the four 2025 quarters published and accrued, and the 2025
 * figure raised and approved. All through the real services on a moved clock. See scripts/lib/performanceDemo.ts for exactly what is built.
 *
 * Usage:
 *   npm run dev:seed-performance-demo
 *
 * Needs: the dev seed accounts (npm run dev:seed-test-accounts), the active agreement template (npm run dev:esign-template), DEV_SEED_PASSWORD and
 * DEV_SEED_TOTP_SECRET (for the investors and the second seed admin it may create), and the local Postgres, Redis and MinIO. Refuses unless NODE_ENV
 * is exactly "development" and DATABASE_URL is the local dev database. Re-running builds only what is missing. Prints counts, the package id and
 * the 2025 figure; never a secret.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { readSeedSecrets } from "./lib/devSeedGuard";
import { assertPerformanceDemoAllowed } from "./lib/performanceDemo";

async function main() {
  assertPerformanceDemoAllowed(process.env);
  const secrets = readSeedSecrets(process.env);

  // Loaded only after the guard has passed, so a refused run never opens a connection.
  const { seedPerformanceDemo, PERF_DEMO_YEAR } = await import("./lib/performanceDemo");
  const { closeConnections } = await import("./lib/publishCoveringPeriod");
  try {
    const r = await seedPerformanceDemo({ secrets });
    console.log("\n=== Performance demo (development) ===");
    console.log(`Package id: ${r.packageId}${r.packageCreated ? " (created)" : " (already there)"}`);
    console.log(`Second seed admin: ${r.secondAdminCreated ? "created" : "already there"}`);
    console.log(`Investors: ${r.investorsCreated} created, ${r.investorsExisting} already there; ${r.banksValidated} new bank accounts validated`);
    console.log(`Investments: ${r.investmentsBuilt} activated, ${r.investmentsExisting} already there${r.investmentsSkipped > 0 ? `, ${r.investmentsSkipped} not started (the package already has profit periods)` : ""}`);
    console.log(`Profit periods ${PERF_DEMO_YEAR}: ${r.periodsPublished} published now, ${r.periodsExisting} already published`);
    if (r.figure.outcome === "blocked") {
      console.log(`${PERF_DEMO_YEAR} figure: NOT published${r.figure.pct ? ` (would be ${r.figure.pct}%)` : ""}`);
      for (const b of r.figure.blockers) console.log(`  - ${b}`);
    } else {
      console.log(`${PERF_DEMO_YEAR} figure: ${r.figure.pct}% (${r.figure.label}) ${r.figure.outcome === "published" ? "published now" : "already published"}`);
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
