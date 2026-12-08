import { env, isProduction } from "../config/env";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { normalizeEmail } from "../lib/email";
import { sendEmail } from "../lib/mailer";
import { logger } from "../lib/logger";
import { isRecipientAllowed } from "../lib/emailAllowlist";
import { isReservedEmailDomain } from "../lib/reservedEmailDomains";
import { SIGN_IN_BLOCKED_STATUSES } from "../config/constants";
import { revokeAllFamilies } from "../security/refreshTokens";
import { closeEnrollment, closeMove } from "../security/mfaEnrollment";
import { clearAccountLock } from "../security/lockout";
import { SUPER_ADMIN_ROLE_KEY } from "../users/roles";
import { BRAND } from "../config/brand";

/**
 * Break-glass: the super admin has lost BOTH their authenticator and their recovery codes. Nobody can reset the super admin's two-factor
 * sign-in through the API (admins/service.ts refuses it), so this runs only on the server, by someone with access to it
 * (scripts/break-glass-reset-super-admin-mfa.ts; operator steps: deploy/README.md). There is no web route for it.
 *
 * Order, so the reset is never silent: (1) the security alert list and the super admin are told it is ABOUT to run, and if that email cannot be
 * sent nothing changes; (2) one transaction clears the authenticator, any change waiting to be confirmed and the recovery codes, moves
 * token_version on and writes the audit entry (no actor: no signed-in person did it; the operator's name, the host and the reason are in it);
 * (3) every session ends, the account lockout is lifted, and the same people are told it is done. The super admin then signs in with their
 * password and sets up two-factor sign-in again, with the emailed code, like any admin. Nothing printed or returned carries a secret or code.
 */

export class BreakGlassRefusedError extends Error {}

export interface BreakGlassInput {
  /** Must be the super admin's address: proves the operator means this account. */
  email: string;
  /** The person running it, by name: written to the audit entry and the emails. */
  operator: string;
  reason: string;
  /** The server it ran on. */
  host: string;
}

export type BreakGlassOutcome = { outcome: "nothing_to_reset" } | { outcome: "reset"; doneNoticeSent: boolean };

function recipients(superAdmin: { email: string }): string[] {
  return [...new Set([...env.SECURITY_ALERT_EMAILS, superAdmin.email])];
}

async function sendToAll(to: string[], subject: string, body: string): Promise<void> {
  // Every address, and any failure fails the whole send.
  await Promise.all(to.map((address) => sendEmail(address, subject, body)));
}

export async function breakGlassResetSuperAdminMfa(input: BreakGlassInput): Promise<BreakGlassOutcome> {
  if (env.SECURITY_ALERT_EMAILS.length === 0) {
    throw new BreakGlassRefusedError("The security alert list (SECURITY_ALERT_EMAILS) is empty. The reset is announced there first, so it cannot run without it. Nothing was changed.");
  }
  if (isProduction && !env.SECURITY_ALERT_EMAILS.some((a) => isRecipientAllowed(a, env.EMAIL_ALLOWED_RECIPIENTS) && !isReservedEmailDomain(a))) {
    throw new BreakGlassRefusedError("No address on the security alert list can receive email on this server (EMAIL_ALLOWED_RECIPIENTS, or a reserved test domain), so the reset could not be announced. Nothing was changed.");
  }

  const role = await prisma.userRole.findFirst({ where: { roleKey: SUPER_ADMIN_ROLE_KEY }, include: { user: true } });
  const superAdmin = role?.user;
  if (!superAdmin || superAdmin.email !== normalizeEmail(input.email)) {
    throw new BreakGlassRefusedError("That address is not the super admin's. Nothing was changed.");
  }
  if (superAdmin.passwordPending) {
    throw new BreakGlassRefusedError("The super admin has never set a password, so there is no two-factor sign-in to reset. Send a new set-password link with the bootstrap script's --resend instead. Nothing was changed.");
  }
  if (SIGN_IN_BLOCKED_STATUSES.includes(superAdmin.status)) {
    throw new BreakGlassRefusedError("The super admin account is not active. Nothing was changed.");
  }
  if (!superAdmin.twoFactorEnabled && !superAdmin.twoFactorSecret && !superAdmin.twoFactorPendingSecret) {
    return { outcome: "nothing_to_reset" };
  }

  const to = recipients(superAdmin);
  const facts = [`Account: ${superAdmin.id} (the super admin)`, `Run by: ${input.operator}`, `Server: ${input.host}`, `Reason given: ${input.reason}`];
  const startedAt = new Date();
  try {
    await sendToAll(
      to,
      "Security alert: the super admin's two-factor sign-in is about to be reset",
      [
        `Someone with access to the ${BRAND.name} server is resetting the super admin's two-factor sign-in, because both their authenticator and their recovery codes were reported lost. This is done only on the server; there is no way to do it from the admin portal.`,
        "",
        ...facts,
        `Time: ${startedAt.toISOString()}`,
        "",
        "Once it is done the super admin is signed out everywhere and must set up two-factor sign-in again at their next sign-in. If this was not expected, treat it as a security incident: whoever ran it has access to the server.",
      ].join("\n"),
    );
  } catch (err) {
    logger.error({ err }, "[break-glass] the advance security alert could not be sent");
    throw new BreakGlassRefusedError("The advance security alert could not be sent, so nothing was changed. Fix email sending and run it again.");
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${superAdmin.id}::uuid FOR UPDATE`;
    await tx.user.update({
      where: { id: superAdmin.id },
      data: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorPendingSecret: null, twoFactorPendingExpiresAt: null, tokenVersion: { increment: 1 }, updatedAt: now },
    });
    await tx.mfaRecoveryCode.deleteMany({ where: { userId: superAdmin.id } });
    await auditLog(tx, {
      actor: null,
      action: "super_admin_mfa_break_glass_reset",
      entity: "user",
      entityId: superAdmin.id,
      details: { operator: input.operator, host: input.host, reason: input.reason },
    });
  });

  await revokeAllFamilies(superAdmin.id);
  await closeEnrollment(superAdmin.id);
  await closeMove(superAdmin.id);
  // A super admin who locked the account guessing codes can sign in again at once; whoever runs this already holds the server.
  await clearAccountLock(superAdmin.id);

  let doneNoticeSent = true;
  try {
    await sendToAll(
      to,
      "Security alert: the super admin's two-factor sign-in was reset",
      [
        "The super admin's two-factor sign-in was reset on the server. Their authenticator and recovery codes no longer work and every session of theirs has ended. At their next sign-in they must set it up again, with a code emailed to them.",
        "",
        ...facts,
        `Time: ${now.toISOString()}`,
        "",
        "If this was not expected, treat it as a security incident.",
      ].join("\n"),
    );
  } catch (err) {
    logger.error({ err }, "[break-glass] the completion notice could not be sent");
    doneNoticeSent = false;
  }
  return { outcome: "reset", doneNoticeSent };
}
