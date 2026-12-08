import { env } from "../config/env";
import { MFA_ENROLLMENT_WINDOW_SECONDS } from "../config/constants";
import { getRedis } from "../lib/redis";

/**
 * One MFA enrolment's confirmation attempts. Starting an enrolment (after the emailed code) opens a window with a counter; each
 * confirming code is counted atomically BEFORE it is compared, so parallel guesses cannot exceed MFA_MAX_ATTEMPTS. When they
 * are used up the window closes and the admin starts over with a new emailed code.
 *
 * Moving an enrolled admin's authenticator to a new phone (auth/mfaMove.ts) has its own window of the same kind, plus which second
 * factor opened it (for the audit entry and alert at confirmation).
 */
const attemptsKey = (userId: string) => `mfa_enroll_attempts:${userId}`;
const moveAttemptsKey = (userId: string) => `mfa_move_attempts:${userId}`;
const moveFactorKey = (userId: string) => `mfa_move_factor:${userId}`;

export async function openEnrollment(userId: string): Promise<void> {
  await getRedis().set(attemptsKey(userId), "0", "EX", MFA_ENROLLMENT_WINDOW_SECONDS);
}

export async function closeEnrollment(userId: string): Promise<void> {
  await getRedis().del(attemptsKey(userId));
}

// KEYS: attempts. ARGV: max. {0} = no open enrolment, {1, n} = go ahead and compare, {2} = used up (the window is removed).
const CLAIM = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {0} end
local n = redis.call('INCR', KEYS[1])
if n > tonumber(ARGV[1]) then
  redis.call('DEL', KEYS[1])
  return {2}
end
return {1, n}
`;

export type EnrollmentClaim = { status: "none" } | { status: "exhausted" } | { status: "ok"; attempt: number };

async function claim(key: string): Promise<EnrollmentClaim> {
  const r = (await getRedis().eval(CLAIM, 1, key, env.MFA_MAX_ATTEMPTS)) as [number, number?];
  if (r[0] === 1) return { status: "ok", attempt: Number(r[1]) };
  return { status: r[0] === 2 ? "exhausted" : "none" };
}

export async function claimEnrollmentAttempt(userId: string): Promise<EnrollmentClaim> {
  return claim(attemptsKey(userId));
}

export type MoveFactor = "totp" | "recovery_code";

/** Opens (or reopens, with a fresh count) the window in which the new phone's code may be tried. */
export async function openMove(userId: string, factor: MoveFactor): Promise<void> {
  await getRedis().multi().set(moveAttemptsKey(userId), "0", "EX", MFA_ENROLLMENT_WINDOW_SECONDS).set(moveFactorKey(userId), factor, "EX", MFA_ENROLLMENT_WINDOW_SECONDS).exec();
}

export async function closeMove(userId: string): Promise<void> {
  await getRedis().del(moveAttemptsKey(userId), moveFactorKey(userId));
}

export async function claimMoveAttempt(userId: string): Promise<EnrollmentClaim> {
  return claim(moveAttemptsKey(userId));
}

/** Which second factor opened the move; null once the window is gone. */
export async function moveFactor(userId: string): Promise<MoveFactor | null> {
  const value = await getRedis().get(moveFactorKey(userId));
  return value === "totp" || value === "recovery_code" ? value : null;
}
