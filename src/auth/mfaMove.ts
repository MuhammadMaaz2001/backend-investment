import { prisma } from "../lib/prisma";
import { verifyPassword } from "../lib/password";
import { buildOtpAuthUri, checkTotpCode, generateTotpSecret } from "../lib/totp";
import { sendEmailInBackground } from "../lib/backgroundEmail";
import { auditLog, recordSecurityEvent } from "../lib/auditLog";
import { env } from "../config/env";
import { MFA_ENROLLMENT_WINDOW_SECONDS } from "../config/constants";
import { AppError, NotFoundError, TooManyRequestsError } from "../errors/AppError";
import { issueCode, secondsUntilCodeExpires, takeCooldownOrWait, verifyCode } from "../security/otpStore";
import { lockedForSeconds } from "../security/lockout";
import { useTotpStep } from "../security/mfaChallenge";
import { failedAttempt, lockedOutError, spendTotp } from "../security/accountLock";
import { claimMoveAttempt, closeMove, moveFactor, openMove, type MoveFactor } from "../security/mfaEnrollment";
import { countUnusedRecoveryCodes, replaceRecoveryCodes, spendRecoveryCode } from "../security/recoveryCodes";
import { revokeAllFamilies } from "../security/refreshTokens";
import { notifyMfaEvent } from "./mfaNotices";
import { sendAuthenticatorChangedAlert } from "./mfaAlerts";
import { getRolesAndPermissions, issueTokens } from "./service";
import type { MfaMoveConfirmInput, MfaMoveStartInput } from "./schema";
import { BRAND } from "../config/brand";

/**
 * Moving a signed-in admin's authenticator to a new phone (Account -> Security), for every admin role, the super admin included. No approval:
 * it is the admin's own second factor, like regenerating recovery codes.
 *
 *   start:   password + a code from the OLD authenticator, or (old phone gone) password + a recovery code + a code emailed to the admin.
 *            A new secret is stored PENDING (users.two_factor_pending_secret_enc, encrypted like the live one) for MFA_ENROLLMENT_WINDOW_SECONDS;
 *            the live secret is untouched, so the old phone keeps working until the new one is confirmed.
 *   confirm: a code from the NEW authenticator (5 attempts, counted before comparing). Then, in one transaction, the pending secret replaces the
 *            live one, token_version moves on (every other session ends at once) and a new set of recovery codes replaces the old one, audited.
 *            This session gets a new token pair. The admin, the super admin and SECURITY_ALERT_EMAILS are emailed.
 *
 * Every wrong password or code counts toward the account lockout, like at sign-in, and a locked account is refused before anything is compared.
 */

const MFA_MOVE = "mfa_move";

class MfaMoveError extends AppError {}

const credentialsInvalid = () => new MfaMoveError(401, "MFA_MOVE_CREDENTIALS_INVALID", "The password or code is not correct.");
const totpAlreadyUsed = () => new MfaMoveError(401, "TOTP_ALREADY_USED", "That code has already been used. Wait for the next one from your authenticator app.");
const notEnrolled = () => new MfaMoveError(409, "MFA_NOT_ENROLLED", "Two-factor sign-in is not set up on this account.");
const notStarted = () => new MfaMoveError(409, "MFA_MOVE_NOT_STARTED", "There is no authenticator change waiting to be confirmed. Start again.");
const attemptsExhausted = () =>
  new TooManyRequestsError("Too many incorrect codes. The change was cancelled; your current authenticator still works. Start again.", 1, "MFA_MOVE_ATTEMPTS_EXHAUSTED");

type MoveUser = { id: string; email: string };

async function loadEnrolled(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new NotFoundError("User");
  if (!user.twoFactorEnabled || !user.twoFactorSecret) throw notEnrolled();
  return user as typeof user & { twoFactorSecret: string };
}

async function discardMove(userId: string): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { twoFactorPendingSecret: null, twoFactorPendingExpiresAt: null } });
  await closeMove(userId);
}

/** A failed password or second factor at start: counted toward the lockout, recorded, refused with one message for both. */
async function refuseStart(user: MoveUser, reason: "wrong_password" | "wrong_code" | "wrong_recovery_code", ip: string | undefined): Promise<never> {
  await recordSecurityEvent({ actor: user.id, action: "mfa_move_refused", entity: "user", entityId: user.id, details: { reason }, ip });
  // spendTotp has already counted a wrong authenticator code.
  if (reason !== "wrong_code") {
    const outcome = await failedAttempt(user, { ip });
    if (outcome.newlyLocked) throw lockedOutError(outcome.lockedForSeconds);
  }
  throw credentialsInvalid();
}

export async function getMfaStatus(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true, twoFactorSecret: true, twoFactorPendingExpiresAt: true } });
  if (!user) throw new NotFoundError("User");
  const enrolled = user.twoFactorEnabled && !!user.twoFactorSecret;
  const expiresAt = user.twoFactorPendingExpiresAt;
  return {
    enrolled,
    recoveryCodesRemaining: enrolled ? await countUnusedRecoveryCodes(prisma, userId) : 0,
    move: enrolled && expiresAt && expiresAt > new Date() ? { expiresAt: expiresAt.toISOString() } : null,
  };
}

/** The code emailed for the recovery-code path, so a password and one leaked recovery code are not enough to replace the authenticator. */
export async function requestMoveCode(userId: string) {
  const user = await loadEnrolled(userId);
  const wait = await takeCooldownOrWait(`mfa_move_code:${user.id}`, env.OTP_RESEND_COOLDOWN_SECONDS);
  if (wait > 0) throw new TooManyRequestsError("Please wait before requesting another code", wait);

  const code = await issueCode(MFA_MOVE, user.id, env.OTP_TTL_MINUTES * 60);
  if (!code) {
    throw new TooManyRequestsError("Too many incorrect codes. Please wait a while before asking for another.", await secondsUntilCodeExpires(MFA_MOVE, user.id));
  }
  sendEmailInBackground(
    user.id,
    user.email,
    `Your ${BRAND.name} code to change your authenticator app`,
    `Your code for moving two-factor sign-in to a new authenticator app is ${code}. It expires in ${env.OTP_TTL_MINUTES} minutes. If you did not just ask for it, do not use it, change your password and tell ${env.SUPPORT_EMAIL}.`,
    "[auth] mfa move code email failed to send",
  );
  return { expiresInMinutes: env.OTP_TTL_MINUTES };
}

export async function startMove(userId: string, input: MfaMoveStartInput, ip: string | undefined) {
  const user = await loadEnrolled(userId);
  const locked = await lockedForSeconds(user.id);
  if (locked > 0) throw lockedOutError(locked);

  if (!(await verifyPassword(user.password, input.password))) await refuseStart(user, "wrong_password", ip);

  let factor: MoveFactor;
  if (input.recoveryCode !== undefined) {
    factor = "recovery_code";
    // The emailed code before the recovery code, so a wrong emailed code never spends one of the admin's ten.
    const emailed = await verifyCode(MFA_MOVE, user.id, input.emailCode as string);
    if (emailed === "exhausted") {
      throw new TooManyRequestsError("Too many attempts. Please wait a while and ask for a new code.", await secondsUntilCodeExpires(MFA_MOVE, user.id));
    }
    if (emailed !== "ok") throw new MfaMoveError(400, "EMAIL_CODE_INVALID", "The emailed code is wrong or has expired. Ask for a new one.");
    const spent = await prisma.$transaction((tx) => spendRecoveryCode(tx, user.id, input.recoveryCode as string));
    if (!spent) await refuseStart(user, "wrong_recovery_code", ip);
  } else {
    factor = "totp";
    const outcome = await spendTotp({ id: user.id, email: user.email, twoFactorSecret: user.twoFactorSecret }, input.totp as string);
    if (outcome === "used") throw totpAlreadyUsed();
    if (outcome === "invalid") await refuseStart(user, "wrong_code", ip);
  }

  const secret = generateTotpSecret();
  const expiresAt = new Date(Date.now() + MFA_ENROLLMENT_WINDOW_SECONDS * 1000);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { twoFactorPendingSecret: secret, twoFactorPendingExpiresAt: expiresAt } });
    await auditLog(tx, { actor: user.id, action: "mfa_move_started", entity: "user", entityId: user.id, details: { factor }, ip });
  });
  await openMove(user.id, factor);

  if (factor === "recovery_code") {
    await notifyMfaEvent(user, "recovery_used", { remaining: await countUnusedRecoveryCodes(prisma, user.id), toMoveAuthenticator: true });
  }
  return { secret, otpauthUrl: buildOtpAuthUri(user.email, secret), expiresAt: expiresAt.toISOString() };
}

export async function confirmMove(userId: string, input: MfaMoveConfirmInput, ip: string | undefined) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new NotFoundError("User");
  const pending = user.twoFactorPendingSecret;
  const expiresAt = user.twoFactorPendingExpiresAt;
  // Never started, cancelled, or the admin's two-factor sign-in was reset meanwhile (the reset clears a pending move too).
  if (!user.twoFactorEnabled || !user.twoFactorSecret || !pending || !expiresAt) throw notStarted();
  if (expiresAt <= new Date()) {
    await discardMove(user.id);
    throw notStarted();
  }
  const locked = await lockedForSeconds(user.id);
  if (locked > 0) throw lockedOutError(locked);

  const claim = await claimMoveAttempt(user.id);
  if (claim.status === "none") throw notStarted();
  if (claim.status === "exhausted") {
    await discardMove(user.id);
    throw attemptsExhausted();
  }

  const check = checkTotpCode(input.totp, pending);
  const fresh = check.valid && (await useTotpStep(user.id, check.step, "move"));
  if (!fresh) {
    await recordSecurityEvent({ actor: user.id, action: "mfa_failed", entity: "user", entityId: user.id, details: { factor: "totp", step: "move_confirm", attempt: claim.attempt }, ip });
    const outcome = await failedAttempt(user, { ip });
    if (outcome.newlyLocked || claim.attempt >= env.MFA_MAX_ATTEMPTS) await discardMove(user.id);
    if (outcome.newlyLocked) throw lockedOutError(outcome.lockedForSeconds);
    if (claim.attempt >= env.MFA_MAX_ATTEMPTS) throw attemptsExhausted();
    if (check.valid) throw totpAlreadyUsed();
    throw new MfaMoveError(401, "MFA_CODE_INVALID", "That code is not correct. Enter the current code from the new authenticator app.");
  }

  const factor = await moveFactor(user.id);
  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
    const current = await tx.user.findUnique({
      where: { id: user.id },
      select: { twoFactorEnabled: true, twoFactorPendingSecret: true, twoFactorPendingExpiresAt: true },
    });
    // Reset, cancelled or restarted with a new secret while this code was being checked: nothing changes.
    if (!current?.twoFactorEnabled || current.twoFactorPendingSecret !== pending || !current.twoFactorPendingExpiresAt || current.twoFactorPendingExpiresAt <= now) {
      throw notStarted();
    }
    const updated = await tx.user.update({
      where: { id: user.id },
      data: { twoFactorSecret: pending, twoFactorPendingSecret: null, twoFactorPendingExpiresAt: null, tokenVersion: { increment: 1 }, updatedAt: now },
      select: { tokenVersion: true },
    });
    const recoveryCodes = await replaceRecoveryCodes(tx, user.id, now);
    await auditLog(tx, { actor: user.id, action: "mfa_authenticator_changed", entity: "user", entityId: user.id, details: { factor, recoveryCodesReplaced: true }, ip });
    return { recoveryCodes, tokenVersion: updated.tokenVersion };
  });

  // The code just used is now a sign-in code too: it cannot be replayed at /auth/mfa/verify in its own step.
  await useTotpStep(user.id, check.step as number);
  await closeMove(user.id);
  // Every session ends (token_version has moved on); this device alone is handed a new pair.
  await revokeAllFamilies(user.id);
  const { roles, permissions } = await getRolesAndPermissions(user.id);
  const tokens = await issueTokens(user.id, roles, permissions, result.tokenVersion);

  await notifyMfaEvent(user, "authenticator_changed");
  await sendAuthenticatorChangedAlert({ userId: user.id, factor, ip, at: now });
  return { ...tokens, recoveryCodes: result.recoveryCodes };
}

/** Drops a move that has not been confirmed; the current authenticator was never touched. Idempotent. */
export async function cancelMove(userId: string): Promise<void> {
  await prisma.user.updateMany({ where: { id: userId, twoFactorPendingExpiresAt: { not: null } }, data: { twoFactorPendingSecret: null, twoFactorPendingExpiresAt: null } });
  await closeMove(userId);
}
