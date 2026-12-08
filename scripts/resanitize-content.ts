/**
 * One-off, local dev database only: re-runs the HTML sanitizer over package content sections and disclaimers stored before
 * sanitizing on write existed (see scripts/lib/resanitizeContent.ts).
 *
 * Usage:
 *   npm run db:resanitize-content -- --dry-run    (count what would change, change nothing)
 *   npm run db:resanitize-content                 (rewrite the rows that change, one audit entry each)
 */
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

assertLocalDatabaseUrl(process.env.DATABASE_URL);

async function main() {
  const { resanitizeContent } = await import("./lib/resanitizeContent");
  const dryRun = process.argv.includes("--dry-run");
  console.log(dryRun ? "DRY RUN - nothing will be changed.\n" : "Re-sanitising...\n");
  const r = await resanitizeContent({ dryRun });
  console.log(`content sections (richtext/table): scanned ${r.sections.scanned}, ${dryRun ? "would change" : "changed"} ${r.sections.changed}`);
  console.log(`package disclaimers:               scanned ${r.disclaimers.scanned}, ${dryRun ? "would change" : "changed"} ${r.disclaimers.changed}`);
  for (const id of r.changedIds.sections) console.log(`  section ${id}`);
  for (const id of r.changedIds.packages) console.log(`  package ${id}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
