/**
 * The staging demo set (scripts/lib/stagingSeed.ts): admins (not the super admin), three KYC-approved investors, an agent, three published
 * packages and the published agreement. Safe to re-run: what exists is left as it is.
 *
 * Usage, on the staging server (deploy/README.md):
 *   docker compose -f deploy/docker-compose.staging.yml run --rm seed-staging
 * which runs `node dist/scripts/seed-staging.js` with STAGING_SEED_EMAIL, STAGING_SEED_PASSWORD, STAGING_SEED_ADMIN_PASSWORD and, optionally,
 * STAGING_SEED_TOTP_SECRET in its environment. Refuses to run anywhere but a staging server (NODE_ENV=production, APP_ENV=staging), and
 * before reading anything else, so a refused run opens no connection. Prints no secret.
 */
import { assertStagingSeedAllowed, readStagingSeedSecrets } from "./lib/stagingSeed";

async function main() {
  assertStagingSeedAllowed(process.env);
  const secrets = readStagingSeedSecrets(process.env);
  // Loaded only after the guard has passed (the config module connects nothing on import, but reads and checks the whole environment).
  const { seedStaging } = await import("./lib/stagingSeed");
  console.log("\n=== Staging demo set ===");
  await seedStaging({ secrets, log: (line) => console.log(line) });
  console.log("\nPasswords are the STAGING_SEED_* values you supplied; they are not shown here. The super admin is not seeded: create it with admin:bootstrap.\n");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
