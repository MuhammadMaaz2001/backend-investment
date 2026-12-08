/**
 * Production bootstrap of the one super admin.
 *
 * Usage:
 *   npx ts-node scripts/bootstrap-super-admin.ts --email <address> [--name "<full name>"]
 *   npx ts-node scripts/bootstrap-super-admin.ts --email <address> --resend
 *
 * Runs only if no super_admin exists: creates the account with NO password and emails a single-use set-password link (72 hours). The
 * first sign-in after setting a password goes through MFA enrolment like any admin's. Never prints a password, token or code.
 * Refuses if a super admin already exists; the one exception is `--resend`, which sends a fresh link to a super admin who has never
 * set a password (the first link expired unused) - it refuses as soon as one has signed in.
 *
 * Reads DATABASE_URL, RESEND_API_KEY, ADMIN_PORTAL_URL ... from the environment like the server does, so run it where the server's
 * environment is set. It is not guarded to the local database, on purpose: production is what it is for.
 */
import "dotenv/config";
import { z } from "zod";
import { emailAddress } from "../src/lib/zod";
import { prisma } from "../src/lib/prisma";
import { BootstrapRefusedError, bootstrapSuperAdmin } from "../src/admins/bootstrap";

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const parsed = emailAddress.safeParse(argValue("email"));
  if (!parsed.success) {
    console.error("Usage: bootstrap-super-admin --email <address> [--name \"<full name>\"] [--resend]");
    process.exitCode = 1;
    return;
  }
  const name = z.string().trim().min(1).max(200).optional().parse(argValue("name"));
  try {
    const { outcome } = await bootstrapSuperAdmin({ email: parsed.data, name, resend: process.argv.includes("--resend") });
    console.log(
      outcome === "created"
        ? "The super admin account was created and a set-password link was emailed to it. The link works once and expires in 72 hours."
        : "A new set-password link was emailed to the super admin. The earlier link no longer works.",
    );
  } catch (err) {
    if (err instanceof BootstrapRefusedError) {
      console.error(err.message);
    } else {
      // Never the error object itself: it can carry the recipient's address or a provider message.
      console.error("The super admin could not be set up (the email could not be sent, or the database refused). Nothing was left half-done; run the command again.");
    }
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

void main();
