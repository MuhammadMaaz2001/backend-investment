/**
 * Dev-only: fills the real catalog with demo data through the real services (see scripts/lib/realDemoSeed.ts for what it makes).
 *
 *   npm run dev:seed-real-demo                          every step, in order
 *   npm run dev:seed-real-demo -- --only platinum,bronze  just those steps
 *   npm run dev:seed-real-demo -- --manifest <path>     keep the record of what it made somewhere else (never inside the repository)
 *
 * Needs the real catalog (npm run dev:reset-to-real-catalog), the seed admin accounts (npm run dev:seed-test-accounts) and the active agreement
 * template (npm run dev:esign-template). Stop the dev server and worker first. Safe to run again: it carries on from where it stopped and makes
 * nothing twice. Refuses anything but the local dev database in NODE_ENV=development against an Airwallex sandbox. Prints no secret and no
 * personal data.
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
import { STAGE_ORDER, seedRealDemo, type StageName } from "./lib/realDemoSeed";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let only: StageName[] | undefined;
  let manifestPath = DEFAULT_MANIFEST_PATH;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--only") {
      const names = (args[i + 1] ?? "").split(",").filter(Boolean);
      const bad = names.filter((n) => !STAGE_ORDER.includes(n as StageName));
      if (names.length === 0 || bad.length) throw new Error(`--only takes some of: ${STAGE_ORDER.join(", ")}.`);
      only = names as StageName[];
      i += 1;
    } else if (args[i] === "--manifest") {
      if (!args[i + 1]) throw new Error("--manifest needs a file path.");
      manifestPath = args[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument "${args[i]}".`);
    }
  }
  assertManifestOutsideRepo(manifestPath, resolve(__dirname, ".."));
  const manifest = new ManifestStore(manifestPath);
  await seedRealDemo({ manifest, only, log: (line) => console.log(line) });
  console.log("\nDone.");
}

main()
  .catch((err) => {
    console.error(`\nThe demo seed stopped: ${err instanceof Error ? err.message : "unknown error"}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeAllQueues().catch(() => undefined);
    await prisma.$disconnect();
    await closeRedis().catch(() => undefined);
  });
