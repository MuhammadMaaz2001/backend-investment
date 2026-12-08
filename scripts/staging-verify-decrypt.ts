/**
 * Read-only check that this environment's FIELD_ENCRYPTION_KEYS and BLIND_INDEX_KEY open the data in its database (scripts/lib/verifyDecrypt.ts):
 * run on staging after the development database is restored there (deploy/COPY-DEV-TO-STAGING.md), and on development before the dump.
 * Prints labels and OK/FAIL counts only, never a value, key or connection string. Exit 0 = every check OK and at least one value
 * decrypted; 1 = a failure or nothing to check.
 *
 * Usage:
 *   npm run staging:verify-decrypt [-- --sample 50]                local (development database from .env)
 *   docker compose ... run --rm api verify-decrypt [--sample 50]   staging server (deploy/README.md's `dc`)
 */
import { formatDecryptReport, verifyDecryption } from "./lib/verifyDecrypt";

function sampleArg(argv: string[]): number | undefined {
  const i = argv.indexOf("--sample");
  if (i < 0) return undefined;
  const n = Number(argv[i + 1]);
  if (!Number.isInteger(n)) throw new Error("--sample needs a whole number.");
  return n;
}

async function main() {
  const report = await verifyDecryption({ sample: sampleArg(process.argv.slice(2)) });
  console.log("\n=== Field decryption check (read-only) ===");
  for (const line of formatDecryptReport(report)) console.log(line);
  const decrypted = report.columns.reduce((n, c) => n + c.ok, 0);
  if (report.fail > 0) console.log("\nFAIL: some values do not open with these keys. Are FIELD_ENCRYPTION_KEYS and BLIND_INDEX_KEY the development ones?");
  else if (decrypted === 0) console.log("\nFAIL: nothing was decrypted, so the keys are not confirmed (is this the right database?).");
  else console.log("\nOK");
  return report.fail === 0 && decrypted > 0;
}

main()
  .then((ok) => process.exit(ok ? 0 : 1))
  .catch((err) => {
    // A message only: a stack or a driver error object can carry a connection string.
    console.error(err instanceof Error ? err.message.split("\n")[0] : "The check could not run.");
    process.exit(1);
  });
