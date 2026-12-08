/**
 * Dev-only helper: creates (or upserts) a test user with MFA enabled and every admin role
 * this repo's endpoints currently gate on, so the admin MFA flow (A4b) can be exercised
 * end-to-end without a phone authenticator app, and the same account/session works across
 * whichever slice you're testing (KYC compliance, catalog, ...) without a manual role grant.
 *
 * Guarded like every other dev script (scripts/lib/localDbGuard.ts): it refuses to run unless DATABASE_URL is the
 * local dev database. It used to have no guard and a password written into the source, which made running it against
 * the wrong database create a known-credential admin.
 *
 * The password is read from DEV_TEST_ADMIN_PASSWORD (in .env) and never printed. With none set, an account that does
 * not exist yet gets a random password nobody sees (sign in through "forgot password" - the code is in the dev email
 * outbox), and an account that already exists keeps the password it has.
 *
 * Usage: npm run db:create-test-admin
 */
import "./lib/noRealEmail";
import { randomBytes } from "node:crypto";
import { authenticator } from "otplib";
import { prisma } from "../src/lib/prisma";
import { hashPassword } from "../src/lib/password";
import { assignRoles } from "../src/users/roles";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

assertLocalDatabaseUrl(process.env.DATABASE_URL);

const TEST_EMAIL = "admin-test@example.local";
// compliance_admin: kyc/adminRoutes.ts (Slice 1 C1-C4). admin: categories/routes.ts +
// packages/routes.ts (Slice 2). Add to this list as future slices introduce new admin roles
// — one shared test account, not a fresh manual grant each time (see CLAUDE.md).
const TEST_ROLES = ["compliance_admin", "admin"];

async function main() {
  const secret = authenticator.generateSecret();
  const chosenPassword = process.env.DEV_TEST_ADMIN_PASSWORD;
  // Generated only when the account has to be created and nothing was chosen; never printed.
  const passwordHash = await hashPassword(chosenPassword || randomBytes(24).toString("base64url"));

  const user = await prisma.user.upsert({
    where: { email: TEST_EMAIL },
    update: {
      ...(chosenPassword ? { password: passwordHash } : {}),
      status: "active",
      emailVerified: true,
      twoFactorEnabled: true,
      twoFactorSecret: secret,
      updatedAt: new Date(),
    },
    create: {
      email: TEST_EMAIL,
      password: passwordHash,
      status: "active",
      emailVerified: true,
      twoFactorEnabled: true,
      twoFactorSecret: secret,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });

  await assignRoles(user.id, TEST_ROLES);

  const code = authenticator.generate(secret);

  console.log("\n=== Dev test admin ready ===");
  console.log(`userId:        ${user.id}`);
  console.log(`email:         ${TEST_EMAIL}`);
  console.log(chosenPassword ? "password:      (the value of DEV_TEST_ADMIN_PASSWORD)" : "password:      (not set - use 'forgot password'; the code is in the dev email outbox)");
  console.log(`roles:         ${TEST_ROLES.join(", ")}`);
  console.log(`TOTP secret:   ${secret}`);
  console.log(`TOTP code now: ${code}`);
  console.log("\nCode is valid for ~30s — re-run this script anytime to get a fresh one.");
  console.log("Secret can also be added to an authenticator app if you want a live one.\n");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
