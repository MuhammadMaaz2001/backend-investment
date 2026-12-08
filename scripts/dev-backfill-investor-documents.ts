/**
 * Dev only, idempotent: writes the investment confirmation, withdrawal confirmation and signing certificate for records that existed
 * before those documents did (src/statements/backfillDocuments.ts). Rings no bells. Refuses anything but the local dev database and
 * NODE_ENV=production. Needs MinIO running (the PDFs are stored there). Run it before starting the backend, or the statements sweep
 * may write some of them first (with a bell).
 *
 * Usage: npm run dev:backfill-investor-documents
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertDevSeedAllowed } from "./lib/devSeedGuard";

async function main() {
  assertDevSeedAllowed(process.env);
  const { backfillInvestorDocuments } = await import("../src/statements/backfillDocuments");
  const report = await backfillInvestorDocuments();
  const line = (label: string, c: { created: number; existed: number; notReady: number }) => console.log(`${label.padEnd(26)} written ${c.created}   already there ${c.existed}   not ready ${c.notReady}`);
  console.log("");
  line("investment confirmations", report.investmentCertificates);
  line("withdrawal confirmations", report.withdrawalConfirmations);
  line("signing certificates", report.signingCertificates);
  for (const u of report.unresolved) console.log(`  NOT YET ${u.internalRef}: ${u.reason}`);
  console.log("");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
