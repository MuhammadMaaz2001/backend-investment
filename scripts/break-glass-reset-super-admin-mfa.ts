/**
 * Break-glass reset of the SUPER ADMIN's two-factor sign-in, for when both their authenticator and their recovery codes are lost.
 *
 * Usage (on the server, in the worker container; operator steps: deploy/README.md):
 *   npx ts-node scripts/break-glass-reset-super-admin-mfa.ts --email <super admin address> --operator "<your full name>" \
 *     --reason "<why, at least 10 characters>" --confirm RESET-SUPER-ADMIN-MFA
 *
 * Announces the reset to SECURITY_ALERT_EMAILS and the super admin FIRST and refuses if that email cannot be sent; then clears the
 * authenticator and recovery codes, ends every session and writes the audit entry; then says it is done (src/admins/breakGlass.ts).
 * Any other admin's two-factor sign-in is reset by the super admin in the admin portal, not here.
 *
 * Reads DATABASE_URL, REDIS_URL, the email settings ... from the environment like the server does, so run it where the server's environment
 * is set. Not guarded to the local database, on purpose: production is what it is for. Never prints an address, a secret or a code.
 */
import "dotenv/config";
import { hostname } from "node:os";
import { z } from "zod";
import { emailAddress } from "../src/lib/zod";
import { prisma } from "../src/lib/prisma";
import { closeRedis } from "../src/lib/redis";
import { BreakGlassRefusedError, breakGlassResetSuperAdminMfa } from "../src/admins/breakGlass";

const CONFIRM_PHRASE = "RESET-SUPER-ADMIN-MFA";
const USAGE = `Usage: break-glass-reset-super-admin-mfa --email <super admin address> --operator "<your full name>" --reason "<why>" --confirm ${CONFIRM_PHRASE}`;

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const argsSchema = z.object({
  email: emailAddress,
  operator: z.string().trim().min(2).max(200),
  reason: z.string().trim().min(10).max(1000),
  confirm: z.literal(CONFIRM_PHRASE),
});

async function main() {
  const parsed = argsSchema.safeParse({ email: argValue("email"), operator: argValue("operator"), reason: argValue("reason"), confirm: argValue("confirm") });
  if (!parsed.success) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  try {
    const result = await breakGlassResetSuperAdminMfa({ ...parsed.data, host: hostname() });
    if (result.outcome === "nothing_to_reset") {
      console.log("The super admin has no two-factor sign-in set up, so there was nothing to reset. Nothing was changed.");
    } else {
      console.log("The super admin's two-factor sign-in was reset and every session of theirs has ended. They set it up again at their next sign-in.");
      if (!result.doneNoticeSent) {
        console.error("The reset is done, but the 'it is done' email could not be sent (the advance alert was sent). Tell the security alert list yourself.");
        process.exitCode = 2;
      }
    }
  } catch (err) {
    if (err instanceof BreakGlassRefusedError) {
      console.error(err.message);
    } else {
      // Never the error object itself: it can carry an address or a provider message.
      console.error("The reset could not be completed (the database or Redis refused). If the advance alert was sent, check the audit log for super_admin_mfa_break_glass_reset before running it again.");
    }
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
    await closeRedis();
  }
}

void main();
