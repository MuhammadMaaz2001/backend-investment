import { authenticator } from "otplib";
import { MFA_ISSUER } from "../config/constants";

// A dedicated instance (cloned off the shared otplib singleton), not the singleton itself —
// so this app's verification window can't leak into or be overridden by any other otplib
// consumer that imports { authenticator } from "otplib" directly for secret/code generation
// only (scripts/create-test-admin.ts, tests/factories/users.ts), and vice versa.
//
// window: 1 accepts a code from one 30s step before or after the current one (~90s of total
// tolerance) instead of otplib's default window: 0 (zero tolerance — a code is only valid
// during the exact 30s tick the server computes it for). That default is what made every
// authenticator-app code get rejected: with no drift allowance at all, the server and the
// phone have to agree on the current time step to the second, which real clocks essentially
// never do. window: 1 is the standard, narrow allowance recommended for TOTP (RFC 6238) — it
// does not meaningfully weaken the check (an attacker still has to land a 6-digit guess within
// one of 3 valid 30s windows, and repeated guesses are already capped by MFA_MAX_ATTEMPTS in
// auth/service.ts).
const totpAuthenticator = authenticator.clone({ window: 1 });

// Never logs the secret or a code anywhere in this module — every function here only ever
// returns a value to its caller.

export function generateTotpSecret(): string {
  return totpAuthenticator.generateSecret();
}

export function verifyTotpCode(token: string, secret: string): boolean {
  return totpAuthenticator.check(token, secret);
}

/** The 30-second step a TOTP code is for, counted from the epoch (what a used-code record is keyed on). */
export function currentTotpStep(now: number = Date.now()): number {
  return Math.floor(now / 1000 / totpAuthenticator.allOptions().step);
}

/**
 * Like verifyTotpCode, but also says WHICH time step the code belongs to (the current one, or one either side of it that
 * the drift window accepts), so the caller can refuse the same code a second time — a code is valid once per user per
 * step, however many times the window would otherwise let it through.
 */
export function checkTotpCode(token: string, secret: string, now: number = Date.now()): { valid: false } | { valid: true; step: number } {
  const delta = totpAuthenticator.checkDelta(token, secret);
  return delta === null ? { valid: false } : { valid: true, step: currentTotpStep(now) + delta };
}

// otpauth://totp/{issuer}:{accountEmail}?secret=...&issuer=...&algorithm=SHA1&digits=6&period=30
// — what admin-web renders as a QR code for an authenticator app to scan during enrollment.
export function buildOtpAuthUri(accountEmail: string, secret: string): string {
  return totpAuthenticator.keyuri(accountEmail, MFA_ISSUER, secret);
}
