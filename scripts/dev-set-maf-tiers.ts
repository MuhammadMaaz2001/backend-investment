/**
 * One-off, local-database-guarded: gives the DEV Multi-Asset Fund package the brochure's ROI range for each
 * tenure (1y 18-21, 2y 19-22, 3y 20-22, 4y 21-24, 5y 22-26). Only the dynamic package named exactly
 * "Multi-Asset Fund", only on the local dev database; it changes nothing else. Re-running is a no-op.
 * Follow it with `npm run db:backfill-roi-ranges` to give the package's signed investments their range.
 *
 * Usage: npm run dev:maf-tiers
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

const PACKAGE_NAME = "Multi-Asset Fund";
const BROCHURE_TIERS = [
  { tenureYears: 1, roiMin: "18", roiMax: "21" },
  { tenureYears: 2, roiMin: "19", roiMax: "22" },
  { tenureYears: 3, roiMin: "20", roiMax: "22" },
  { tenureYears: 4, roiMin: "21", roiMax: "24" },
  { tenureYears: 5, roiMin: "22", roiMax: "26" },
];

async function main() {
  assertLocalDatabaseUrl(process.env.DATABASE_URL);
  const { prisma } = await import("../src/lib/prisma");
  const { updatePackage } = await import("../src/packages/service");
  const matches = await prisma.package.findMany({ where: { name: PACKAGE_NAME, isDynamic: true } });
  if (matches.length !== 1) throw new Error(`Expected exactly one dynamic package named "${PACKAGE_NAME}", found ${matches.length}. Nothing changed.`);
  // No actor: a local setup step, not an admin's change, so no audit entry or email is written.
  await updatePackage(matches[0].id, { roiTiers: BROCHURE_TIERS });
  console.log(`Set the brochure's ${BROCHURE_TIERS.length} tiers on "${PACKAGE_NAME}".`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
