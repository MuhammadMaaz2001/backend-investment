/**
 * Dev-only: one Gold investment, active from 1 October 2025 with yearly payouts, for a person to take through the admin side in admin-web
 * (see scripts/lib/adminWalkthrough.ts). Nothing after activation is made.
 *
 *   npm run dev:seed-admin-walkthrough
 *   npm run dev:seed-admin-walkthrough -- --manifest <path>   the demo manifest kept somewhere else (never inside the repository)
 *
 * Needs the real catalog, the seed admin accounts and the active agreement template, as the demo seed does. Safe to run again. Refuses anything
 * but the local dev database in NODE_ENV=development against an Airwallex sandbox (the demo seed's guard). Prints no secret.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { resolve } from "node:path";
import { assertRealDemoSeedAllowed } from "./lib/realDemoSeed";

assertRealDemoSeedAllowed(process.env);

import { prisma } from "../src/lib/prisma";
import { closeRedis } from "../src/lib/redis";
import { closeAllQueues } from "../src/jobs/background";
import { DEFAULT_MANIFEST_PATH, ManifestStore, assertManifestOutsideRepo } from "./lib/demoManifest";
import { seedAdminWalkthrough } from "./lib/adminWalkthrough";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let manifestPath = DEFAULT_MANIFEST_PATH;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--manifest" && args[i + 1]) {
      manifestPath = args[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument "${args[i]}".`);
    }
  }
  assertManifestOutsideRepo(manifestPath, resolve(__dirname, ".."));
  const r = await seedAdminWalkthrough({ manifest: new ManifestStore(manifestPath), log: (line) => console.log(line) });
  console.log(`\n${r.resumed ? "Already there" : "Made"}: ${r.reference} for ${r.investor}, ${r.principal} USD, ${r.payoutFrequency} payouts, active from ${r.startDate}, matures ${r.maturityDate}.`);
}

main()
  .catch((err) => {
    console.error(`\nThe walkthrough seed stopped: ${err instanceof Error ? err.message : "unknown error"}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeAllQueues().catch(() => undefined);
    await prisma.$disconnect();
    await closeRedis().catch(() => undefined);
  });
