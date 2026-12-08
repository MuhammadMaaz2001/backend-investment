/**
 * Idempotent, dev-database-guarded: gives every signed investment without a frozen ROI range the one its package
 * gives it (a fixed package's range, or a dynamic package's tier for the tenure chosen). Never guesses: anything it
 * cannot settle is printed with the reason and left empty, for a super admin to supply. Re-run it after entering
 * a package's tiers.
 *
 * Usage: npm run db:backfill-roi-ranges
 */
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

async function main() {
  assertLocalDatabaseUrl(process.env.DATABASE_URL);
  const { backfillRoiRanges } = await import("../src/returns/backfill");
  const report = await backfillRoiRanges();
  console.log(`\nfilled now: ${report.filled}   left unresolved: ${report.unresolved.length}`);
  for (const u of report.unresolved) console.log(`  UNRESOLVED ${u.internalRef} [${u.status}] on "${u.packageName}": ${u.reason}`);
  console.log("");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
