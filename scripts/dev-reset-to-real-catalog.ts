/**
 * Dev-only: keeps the real catalog (the packages, categories and SPVs named in scripts/lib/realCatalogReset.ts) and removes every other
 * package, category and SPV with everything that depends on them. Users, KYC, agreement templates and the audit log stay.
 *
 *   npm run dev:reset-to-real-catalog               a dry run: the same transaction, rolled back; prints what an apply would do
 *   npm run dev:reset-to-real-catalog -- --apply    does it
 *
 * Refuses anything but the local development database in NODE_ENV=development. Take a backup first and stop the dev server and worker:
 * a running worker can write while this runs. Stored files of removed records are deleted after the commit. Prints counts and catalog
 * names only, never a connection string or personal data.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertResetAllowed } from "./lib/realCatalogReset";

assertResetAllowed(process.env);

import { prisma } from "../src/lib/prisma";
import { listObjectKeys } from "../src/lib/s3";
import { removeStoredFiles } from "../src/deletion/service";
import { REAL_CATALOG, ResetRefused, ResetVerificationFailed, formatReport, resetToRealCatalog } from "./lib/realCatalogReset";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--apply");
  if (unknown.length) throw new Error(`Unknown argument "${unknown[0]}". The only option is --apply.`);
  const apply = args.includes("--apply");

  const [admin] = await prisma.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM user_roles WHERE role_key = 'super_admin' LIMIT 1`;
  if (apply && !admin) throw new Error("No super admin exists to audit the category move as.");

  const report = await resetToRealCatalog(prisma, REAL_CATALOG, { apply, actorId: admin?.user_id });

  if (apply) {
    await removeStoredFiles(report.files);
  } else {
    // Count what an apply would delete from storage (listing only).
    const found = new Set(report.files.keys);
    for (const prefix of report.files.prefixes) for (const key of await listObjectKeys(prefix)) found.add(key);
    report.files = { keys: [...found], prefixes: [] };
  }
  console.log(formatReport(report));
  if (!apply) console.log("\nNothing was changed. Run with --apply to do it.");
}

main()
  .catch((err) => {
    if (err instanceof ResetRefused || err instanceof ResetVerificationFailed) console.error(`\n${err.message}`);
    else console.error(`\nThe reset failed (${err instanceof Error ? err.name : "unknown"}${(err as { code?: string }).code ? `, ${(err as { code?: string }).code}` : ""}). Nothing was committed by this step.`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
