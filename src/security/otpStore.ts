import { createHmac } from "node:crypto";
import { env } from "../config/env";
import { generateOtp } from "../lib/otp";
import { getRedis } from "../lib/redis";

/**
 * One-time codes (email verification, password reset) with an ATOMIC attempt limit.
 *
 * Why Lua: the old counter was read, compared in the app, then written back, so N parallel guesses all read "0 attempts"
 * and all got checked. Here the increment, the limit and the comparison happen inside one Redis script, so however many
 * guesses arrive at once, at most `maxAttempts` of them are ever compared with the real code.
 *
 * Two rules the old flow lacked:
 *  - Asking for a new code while one is live does NOT reset the attempt counter. A re-issue replaces the code and
 *    refreshes the lifetime of both keys, but the count carries over, so requesting codes over and over gains no extra
 *    guesses.
 *  - Once the attempts are used up the code stays dead until it would have expired: a new code is not issued meanwhile
 *    (`issueCode` returns null), instead of the attempts being handed back by deleting the record.
 *
 * The stored value is an HMAC of the code (keyed with OTP_HMAC_SECRET), not a bare hash of a six-digit number.
 */

export type VerifyResult = "ok" | "missing" | "exhausted" | "wrong";

const hashKey = (namespace: string, subject: string) => `code:${namespace}:${subject}`;
const attemptsKey = (namespace: string, subject: string) => `code_attempts:${namespace}:${subject}`;

function digest(namespace: string, subject: string, code: string): string {
  return createHmac("sha256", env.OTP_HMAC_SECRET).update(`${namespace}:${subject}:${code}`).digest("hex");
}

// KEYS: code, attempts. ARGV: new digest, ttl seconds, max attempts. 0 = refused (attempts used up), 1 = issued.
const ISSUE = `
local n = tonumber(redis.call('GET', KEYS[2]) or '0')
if n >= tonumber(ARGV[3]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
if n > 0 then redis.call('EXPIRE', KEYS[2], ARGV[2]) end
return 1
`;

// KEYS: code, attempts. ARGV: candidate digest, max attempts. 0 = no live code, 1 = match (both keys removed),
// 2 = attempts used up, 3 = wrong code. The count is taken BEFORE the comparison and never given back.
const VERIFY = `
local stored = redis.call('GET', KEYS[1])
if not stored then return 0 end
local n = redis.call('INCR', KEYS[2])
if n == 1 then
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl > 0 then redis.call('PEXPIRE', KEYS[2], ttl) end
end
if n > tonumber(ARGV[2]) then return 2 end
if stored == ARGV[1] then
  redis.call('DEL', KEYS[1], KEYS[2])
  return 1
end
return 3
`;

/** Makes a new code for `subject`, or null when this code's attempts are already used up (nothing is issued then). */
export async function issueCode(namespace: string, subject: string, ttlSeconds: number, maxAttempts: number = env.OTP_MAX_ATTEMPTS): Promise<string | null> {
  const code = generateOtp();
  const issued = await getRedis().eval(ISSUE, 2, hashKey(namespace, subject), attemptsKey(namespace, subject), digest(namespace, subject, code), ttlSeconds, maxAttempts);
  return issued === 1 ? code : null;
}

export async function verifyCode(namespace: string, subject: string, candidate: string, maxAttempts: number = env.OTP_MAX_ATTEMPTS): Promise<VerifyResult> {
  const result = await getRedis().eval(VERIFY, 2, hashKey(namespace, subject), attemptsKey(namespace, subject), digest(namespace, subject, candidate), maxAttempts);
  return (["missing", "ok", "exhausted", "wrong"] as const)[Number(result)] ?? "missing";
}

/**
 * "At most one per `seconds`" for a key: true if the caller may go ahead, false if one was made inside that time. A single
 * SET NX, so two simultaneous callers cannot both pass.
 */
export async function takeCooldown(key: string, seconds: number): Promise<boolean> {
  return (await getRedis().set(`cooldown:${key}`, "1", "EX", seconds, "NX")) === "OK";
}

/** Like takeCooldown, but answers 0 if the caller may go ahead, or the whole seconds still to wait (at least 1). */
export async function takeCooldownOrWait(key: string, seconds: number): Promise<number> {
  if (await takeCooldown(key, seconds)) return 0;
  const left = await getRedis().ttl(`cooldown:${key}`);
  return Math.max(1, left);
}

/** Seconds until a used-up code (and its attempt count) disappears, which is when a new one can be issued; at least 1. */
export async function secondsUntilCodeExpires(namespace: string, subject: string): Promise<number> {
  return Math.max(1, await getRedis().ttl(hashKey(namespace, subject)));
}
