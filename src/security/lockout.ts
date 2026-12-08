import { LOCKOUT_DURATIONS_SECONDS, LOCKOUT_FAILURE_THRESHOLD, LOCKOUT_FAILURE_WINDOW_SECONDS, LOCKOUT_LEVEL_MEMORY_SECONDS } from "../config/constants";
import { getRedis } from "../lib/redis";

/**
 * Progressive account lockout. Failed passwords and failed second-factor codes both count against the ACCOUNT (not the
 * address they came from, and not the login attempt), so signing in again does not hand the attempts back: after
 * LOCKOUT_FAILURE_THRESHOLD failures the account is locked for 15 minutes, and if it fails that many times again after
 * unlocking, for an hour (and an hour every time after). The state lives in Redis; a complete successful sign-in clears
 * the count and the level.
 *
 * Counting and locking are one Lua script, so parallel failures cannot slip past the threshold.
 */

const failKey = (userId: string) => `auth_fail:${userId}`;
const lockKey = (userId: string) => `auth_lock:${userId}`;
const levelKey = (userId: string) => `auth_lock_level:${userId}`;

// KEYS: failures, lock, level. ARGV: threshold, failure window, first lock, repeat lock, level memory.
// Returns {newlyLocked, seconds}: {1, n} only for the failure that tipped it over, {0, remaining} while locked, {0, 0} otherwise.
const RECORD_FAILURE = `
local remaining = redis.call('TTL', KEYS[2])
if remaining > 0 then return {0, remaining} end
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
if n >= tonumber(ARGV[1]) then
  local level = redis.call('INCR', KEYS[3])
  redis.call('EXPIRE', KEYS[3], ARGV[5])
  local seconds = tonumber(ARGV[3])
  if level >= 2 then seconds = tonumber(ARGV[4]) end
  redis.call('SET', KEYS[2], tostring(level), 'EX', seconds)
  redis.call('DEL', KEYS[1])
  return {1, seconds}
end
return {0, 0}
`;

export interface FailureOutcome {
  /** True only for the failure that locked the account (the one the account holder is emailed about). */
  newlyLocked: boolean;
  /** How long the account is locked for from now, in seconds; 0 when it is not locked. */
  lockedForSeconds: number;
}

export async function recordFailure(userId: string): Promise<FailureOutcome> {
  const [first, repeat] = LOCKOUT_DURATIONS_SECONDS;
  const result = (await getRedis().eval(
    RECORD_FAILURE,
    3,
    failKey(userId),
    lockKey(userId),
    levelKey(userId),
    LOCKOUT_FAILURE_THRESHOLD,
    LOCKOUT_FAILURE_WINDOW_SECONDS,
    first,
    repeat,
    LOCKOUT_LEVEL_MEMORY_SECONDS,
  )) as [number, number];
  return { newlyLocked: result[0] === 1, lockedForSeconds: result[1] };
}

/** Seconds left on the account's lock, or 0 if it is not locked. */
export async function lockedForSeconds(userId: string): Promise<number> {
  const ttl = await getRedis().ttl(lockKey(userId));
  return ttl > 0 ? ttl : 0;
}

/** A complete successful sign-in: forget the failures and the level. (A lock still running is left alone.) */
export async function clearFailures(userId: string): Promise<void> {
  await getRedis().del(failKey(userId), levelKey(userId));
}

/** Lifts a running lock as well, and forgets everything: used when the account holder proves control of their mailbox (a password reset). */
export async function clearAccountLock(userId: string): Promise<void> {
  await getRedis().del(failKey(userId), levelKey(userId), lockKey(userId));
}
