/**
 * Rewrites refund approval requests that still hold a whole account number in their stored payload (one `approval_payload_redacted`
 * audit entry each). The sensitive columns themselves are encrypted by the application on every write and the plaintext columns no
 * longer exist, so there is nothing else to backfill. Local development database only. Idempotent.
 *
 * Usage:
 *   npm run db:encrypt-fields -- --dry-run     (count what would be rewritten, change nothing)
 *   npm run db:encrypt-fields                  (rewrite)
 *
 * Needs FIELD_ENCRYPTION_KEYS and BLIND_INDEX_KEY set for real: the rewritten payload carries a keyed fingerprint, and the public
 * development fallback is refused because anything made under it is readable by anyone with this repository.
 */
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

assertLocalDatabaseUrl(process.env.DATABASE_URL);

async function main() {
  const { env } = await import("../src/config/env");
  if (!env.FIELD_CRYPTO_KEYS_CONFIGURED) throw new Error("Set FIELD_ENCRYPTION_KEYS and BLIND_INDEX_KEY first: refusing to run under the public development fallback key.");
  const { Client } = await import("pg");
  const { scrubRefundApprovalPayloads } = await import("./lib/encryptFields");
  const dryRun = process.argv.includes("--dry-run");
  const { DB_SESSION_OPTIONS, PG_UTC_TYPES } = await import("../src/lib/dbSession");
  const db = new Client({ connectionString: process.env.DATABASE_URL, options: DB_SESSION_OPTIONS, types: PG_UTC_TYPES });
  await db.connect();
  try {
    console.log(dryRun ? "DRY RUN - nothing will be changed." : "Rewriting...");
    const scrub = await scrubRefundApprovalPayloads(db, { dryRun, log: console.log });
    console.log(`refund approval requests still holding an account number in their payload: ${scrub.found}${dryRun ? "" : `   rewritten: ${scrub.rewritten}   failed: ${scrub.failed}`}`);
    if (scrub.failed > 0) process.exitCode = 1;
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
