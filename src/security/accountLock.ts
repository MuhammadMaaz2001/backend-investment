import { env } from "../config/env";
import { TooManyRequestsError } from "../errors/AppError";
import { sendEmailInBackground } from "../lib/backgroundEmail";
import { checkTotpCode } from "../lib/totp";
import { recordSecurityEvent } from "../lib/auditLog";
import { lockedForSeconds, recordFailure } from "./lockout";
import { useTotpStep } from "./mfaChallenge";
import { BRAND } from "../config/brand";

// Said when an account is locked and when a limit trips, in the same words, so neither says whether the account exists.
export const LOCKED_MESSAGE = "Too many failed attempts. Please wait a while and try again.";

export function lockedOutError(seconds: number): TooManyRequestsError {
  return new TooManyRequestsError(LOCKED_MESSAGE, seconds);
}

// Told once, by the failure that tips the count over. Carries no code and no link.
function notifyLocked(userId: string, email: string, seconds: number) {
  const minutes = Math.round(seconds / 60);
  const duration = minutes >= 60 ? `${Math.round(minutes / 60)} hour` : `${minutes} minutes`;
  sendEmailInBackground(
    userId,
    email,
    `Your ${BRAND.name} account was temporarily locked`,
    `After several failed attempts to sign in, your ${BRAND.name} account has been locked for ${duration}. You can try again after that. If this was not you, reset your password once the lock ends and contact ${env.SUPPORT_EMAIL}.`,
    "[auth] lockout email failed to send",
  );
}

/** One more failed password or second-factor code against the account; emails its holder when this one locks it. */
export async function failedAttempt(user: { id: string; email: string }, meta: { ip?: string } = {}) {
  const outcome = await recordFailure(user.id);
  if (outcome.newlyLocked) {
    notifyLocked(user.id, user.email, outcome.lockedForSeconds);
    await recordSecurityEvent({ actor: null, action: "account_locked", entity: "user", entityId: user.id, details: { lockedForSeconds: outcome.lockedForSeconds }, ip: meta.ip });
  }
  return outcome;
}

/**
 * Checks an authenticator code for a user who is already signed in (enrolment, recovery-code regeneration, step-up) and spends
 * it: valid AND not used before in its 30-second step. A wrong or reused code counts against the account lockout like any
 * other failed second factor; a locked account is refused before the code is looked at (429).
 */
export async function spendTotp(user: { id: string; email: string; twoFactorSecret: string }, code: string): Promise<"ok" | "invalid" | "used"> {
  const locked = await lockedForSeconds(user.id);
  if (locked > 0) throw lockedOutError(locked);
  const check = checkTotpCode(code, user.twoFactorSecret);
  if (check.valid && (await useTotpStep(user.id, check.step))) return "ok";
  const outcome = await failedAttempt(user);
  if (outcome.newlyLocked) throw lockedOutError(outcome.lockedForSeconds);
  return check.valid ? "used" : "invalid";
}
