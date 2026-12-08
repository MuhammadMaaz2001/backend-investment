import { authenticator } from "otplib";
import { getRedis } from "../../src/lib/redis";
import { currentTotpStep } from "../../src/lib/totp";

/**
 * The super admin's direct money actions need a fresh authenticator code in the X-Step-Up-Code header (approvals/directAction.ts).
 * Most tests of those actions are about the action, not the step-up, so a super admin's headers (tests/helpers/auth.ts) carry the
 * code on their own: read at the moment a request is built, from the secret the factory remembered. A code works once per 30-second
 * step and a test makes many requests in one, so each read also clears the used-step records for the steps around now - sent to
 * Redis before the request that carries the code, on the same connection, so it is in place when the code is checked.
 * Tests OF the step-up build headers without this (`bareAuthHeaderFor`).
 */
const secrets = new Map<string, string>();

export function rememberTotpSecret(userId: string, secret: string): void {
  secrets.set(userId, secret);
}

export const hasTotpSecret = (userId: string) => secrets.has(userId);

export function stepUpCodeNow(userId: string): string | undefined {
  const secret = secrets.get(userId);
  if (!secret) return undefined;
  const step = currentTotpStep();
  void getRedis().del(...[step - 1, step, step + 1].map((s) => `totp_used:${userId}:${s}`));
  return authenticator.generate(secret);
}
