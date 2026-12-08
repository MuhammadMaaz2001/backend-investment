/**
 * Dev-only helper for creating/resetting admin accounts with a chosen role set, so the real
 * MFA enrolment flow (A4c/A4d) and role-gating (roleGuard) can actually be exercised —
 * db:create-test-admin's one hardcoded account holds every admin role at once (can't test role
 * separation) and is created with twoFactorEnabled already true (can't test enrolment, since
 * POST /auth/mfa/enroll/start 409s an already-enrolled account). Real admin account management
 * is Slice 7 scope — this is a local-dev-only stand-in until that exists.
 *
 * Usage:
 *   npx ts-node scripts/dev-admin.ts create --email <email> --roles <role1,role2,...> [--password <password>]
 *   npx ts-node scripts/dev-admin.ts reset-mfa --email <email>
 *
 * Examples (see CLAUDE.md for the full writeup):
 *   npx ts-node scripts/dev-admin.ts create --email admin-only@example.local --roles admin
 *   npx ts-node scripts/dev-admin.ts create --email compliance-only@example.local --roles compliance_admin
 *   npx ts-node scripts/dev-admin.ts create --email super@example.local --roles super_admin
 *   npx ts-node scripts/dev-admin.ts reset-mfa --email admin-only@example.local
 *
 * `create` never sets twoFactorSecret/twoFactorEnabled — the account goes through the real
 * POST /auth/mfa/enroll/start + /confirm flow on first login, same as any real admin would.
 * `reset-mfa` clears an existing account's secret and flips twoFactorEnabled back to false, so
 * a locked-out local account (or one you just want to re-run enrolment against) can start over.
 * Neither command ever prints a working MFA code — that's exactly what db:create-test-admin is
 * for when you just need to get past the MFA gate without testing enrolment itself.
 *
 * Guarded (scripts/lib/localDbGuard.ts) to refuse running against anything but the local
 * "bricketx_portal_dev" database on localhost/127.0.0.1 — same defense-in-depth philosophy as
 * the test suite's own database guard.
 */
import "./lib/noRealEmail";
import { normalizeEmail } from "../src/lib/email";
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

assertLocalDatabaseUrl(process.env.DATABASE_URL);

import { prisma } from "../src/lib/prisma";
import { hashPassword } from "../src/lib/password";
import { ROLES, type Role } from "../src/config/constants";
import { assignRoles } from "../src/users/roles";

const DEFAULT_PASSWORD = "DevAdmin@1234";

function parseArgs(argv: string[]): { command: string; flags: Record<string, string> } {
  const [command, ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for --${key}`);
      }
      flags[key] = value;
      i += 1;
    }
  }
  return { command, flags };
}

function parseRoles(raw: string | undefined): Role[] {
  if (!raw) {
    throw new Error("--roles is required (comma-separated, e.g. --roles admin,compliance_admin)");
  }
  const requested = raw
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);

  if (requested.length === 0) {
    throw new Error("--roles must list at least one role");
  }

  const unknown = requested.filter((r) => !(ROLES as readonly string[]).includes(r));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown role(s): ${unknown.join(", ")}. Valid roles are: ${ROLES.join(", ")}`,
    );
  }

  return requested as Role[];
}

async function createDevAdmin(flags: Record<string, string>) {
  const email = flags.email ? normalizeEmail(flags.email) : flags.email;
  if (!email) {
    throw new Error("--email is required");
  }
  const roles = parseRoles(flags.roles);
  const password = flags.password ?? DEFAULT_PASSWORD;

  const passwordHash = await hashPassword(password);

  const user = await prisma.user.upsert({
    where: { email },
    update: {
      password: passwordHash,
      status: "active",
      emailVerified: true,
      passwordPending: false,
      twoFactorEnabled: false,
      twoFactorSecret: null,
      tokenVersion: { increment: 1 },
      updatedAt: new Date(),
    },
    create: {
      email,
      password: passwordHash,
      status: "active",
      emailVerified: true,
      twoFactorEnabled: false,
      twoFactorSecret: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });

  // Replaces the account's whole role set with the requested one (so re-running `create` with a
  // different --roles fully replaces it rather than only ever adding). Goes through the one role
  // service, which refuses a second super_admin.
  await assignRoles(user.id, roles, { replace: true });


  console.log("\n=== Dev admin ready ===");
  console.log(`userId:   ${user.id}`);
  console.log(`email:    ${email}`);
  console.log(`password: ${password}${flags.password ? "" : " (default — pass --password to set your own)"}`);
  console.log(`roles:    ${roles.join(", ")}`);
  console.log("MFA:      not enrolled — log in, then complete POST /auth/mfa/enroll/start + /confirm.");
  console.log("");
}

async function resetMfa(flags: Record<string, string>) {
  const email = flags.email ? normalizeEmail(flags.email) : flags.email;
  if (!email) {
    throw new Error("--email is required");
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    throw new Error(`No user found with email "${email}"`);
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { twoFactorEnabled: false, twoFactorSecret: null, tokenVersion: { increment: 1 }, updatedAt: new Date() },
  });
  await prisma.mfaRecoveryCode.deleteMany({ where: { userId: user.id } });

  console.log("\n=== MFA reset ===");
  console.log(`userId: ${user.id}`);
  console.log(`email:  ${email}`);
  console.log("MFA:    cleared — this account will go through enrolment again on next use.\n");
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (command === "create") {
    await createDevAdmin(flags);
  } else if (command === "reset-mfa") {
    await resetMfa(flags);
  } else {
    throw new Error(
      `Unknown command "${command ?? ""}". Usage:\n` +
        `  npx ts-node scripts/dev-admin.ts create --email <email> --roles <role1,role2> [--password <password>]\n` +
        `  npx ts-node scripts/dev-admin.ts reset-mfa --email <email>`,
    );
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
