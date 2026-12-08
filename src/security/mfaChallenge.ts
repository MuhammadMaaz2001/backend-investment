import { createHash, randomBytes } from "node:crypto";
import { env } from "../config/env";
import { TOTP_USED_STEP_TTL_SECONDS } from "../config/constants";
import { getRedis } from "../lib/redis";

/**
 * The second step of an admin sign-in, bound to the first.
 *
 * Signing in with the right password returns a random single-use `mfaToken`; the code is sent with that token, not
 * with a user id, so nobody can guess codes for an account they have not just passed the password step for. The token
 * is stored only as a SHA-256 (a leaked Redis cannot be replayed), lives MFA_PENDING_TTL_MINUTES, belongs to one user,
 * and dies on success or when its attempts are used up. Attempts are counted atomically before the code is looked at.
 *
 * A code also works only once per user per 30-second step (`useTotpStep`), so a code seen over a shoulder or in a
 * recording cannot be replayed inside its window.
 */

const challengeKey = (hash: string) => `mfa_challenge:${hash}`;
const attemptsKey = (hash: string) => `mfa_challenge_attempts:${hash}`;
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createChallenge(userId: string): Promise<string> {
  const token = randomBytes(32).toString("hex");
  await getRedis().set(challengeKey(hashToken(token)), userId, "EX", env.MFA_PENDING_TTL_MINUTES * 60);
  return token;
}

// KEYS: challenge, attempts. ARGV: max attempts. {0} = no such challenge, {1, userId, attemptNumber} = go ahead and check
// the code, {2} = attempts used up (the challenge is removed).
const CLAIM_ATTEMPT = `
local userId = redis.call('GET', KEYS[1])
if not userId then return {0} end
local n = redis.call('INCR', KEYS[2])
if n == 1 then
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl > 0 then redis.call('PEXPIRE', KEYS[2], ttl) end
end
if n > tonumber(ARGV[1]) then
  redis.call('DEL', KEYS[1], KEYS[2])
  return {2}
end
return {1, userId, n}
`;

export type ClaimResult = { status: "missing" } | { status: "exhausted" } | { status: "ok"; userId: string; attempt: number };

/** Takes one of the challenge's attempts, atomically. Only a result of "ok" may go on to check the code. */
export async function claimAttempt(token: string): Promise<ClaimResult> {
  const hash = hashToken(token);
  const result = (await getRedis().eval(CLAIM_ATTEMPT, 2, challengeKey(hash), attemptsKey(hash), env.MFA_MAX_ATTEMPTS)) as [number, string?, number?];
  if (result[0] === 1) return { status: "ok", userId: result[1] as string, attempt: Number(result[2]) };
  return { status: result[0] === 2 ? "exhausted" : "missing" };
}

/** The challenge is finished (the code was right, or the last attempt was wrong): it can never be used again. */
export async function endChallenge(token: string): Promise<void> {
  const hash = hashToken(token);
  await getRedis().del(challengeKey(hash), attemptsKey(hash));
}

/**
 * True the first time a (user, 30-second step) is seen, false if that step's code was already used. One SET NX. `scope: "move"` counts
 * the codes of a NEW authenticator apart (auth/mfaMove.ts), so a code from the old phone spent in the same step does not refuse it.
 */
export async function useTotpStep(userId: string, step: number, scope?: "move"): Promise<boolean> {
  const key = scope ? `totp_used:${userId}:${scope}:${step}` : `totp_used:${userId}:${step}`;
  return (await getRedis().set(key, "1", "EX", TOTP_USED_STEP_TTL_SECONDS, "NX")) === "OK";
}
