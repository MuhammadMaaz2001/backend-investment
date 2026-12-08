import { createHash, randomUUID } from "node:crypto";
import { env } from "../config/env";
import { generateOpaqueToken } from "../lib/otp";
import { getRedis } from "../lib/redis";
import { decryptJson, encryptJson } from "./crypto";

/**
 * Refresh tokens, stored only as their SHA-256 (a leaked Redis cannot be replayed), in FAMILIES.
 *
 * Every complete sign-in starts a family; each refresh replaces the family's one live token with a new one. So a family
 * always has at most one live token, and the token a legitimate client holds is always that one. If a token that was
 * ALREADY USED comes back, two parties hold copies of the same session (a thief and the owner): the whole family is revoked.
 *
 * A spent token that comes back within REFRESH_REUSE_GRACE_SECONDS of its rotation is NOT treated as theft: two tabs, a double reload, or a lost
 * response make a browser present the old cookie once more. `rotateRefreshToken` reports how long ago the token was spent; inside the window
 * auth/service.ts answers with the session that rotation produced (`rememberRotation`: the same new refresh token, an access token with the
 * same expiry - nothing extended). The window does not bend the rest: only a replay AFTER it revokes the family.
 *
 * Rotation is one Lua script - read the live record, delete it and leave a "used" marker for it, atomically - which is
 * GETDEL plus the marker. (The command GETDEL itself needs Redis 6.2; development here runs 5.x, so the script keeps this
 * working everywhere. See lib/redis.ts's redisVersionWarning.) The keys use a {hash tag} so both belong to one cluster slot.
 *
 *   refresh:{h}           live token   -> "userId|familyId|tokenVersion"
 *   refresh_used:{h}      spent token  -> the same plus "|<ms when it was spent>", kept for the refresh TTL so a replay is recognised
 *   refresh_family:{f}    the family's live token hash
 *   user_refresh_families:{userId}   the user's families (to end them all)
 */

const ttlSeconds = () => env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60;
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const liveKey = (hash: string) => `refresh:{${hash}}`;
const usedKey = (hash: string) => `refresh_used:{${hash}}`;
const familyKey = (familyId: string) => `refresh_family:${familyId}`;
const userFamiliesKey = (userId: string) => `user_refresh_families:${userId}`;

export interface RefreshRecord {
  userId: string;
  familyId: string;
  tokenVersion: number;
}

function parse(value: string): RefreshRecord {
  const [userId, familyId, tokenVersion] = value.split("|");
  return { userId, familyId, tokenVersion: Number(tokenVersion) };
}
const encode = (r: RefreshRecord) => `${r.userId}|${r.familyId}|${r.tokenVersion}`;

/** A new refresh token for `userId`: the first of a new family, or the next of `familyId`. Returns the token itself (never stored). */
export async function issueRefreshToken(userId: string, tokenVersion: number, familyId: string = randomUUID()): Promise<string> {
  const token = generateOpaqueToken();
  const hash = hashOf(token);
  const redis = getRedis();
  await redis
    .multi()
    .set(liveKey(hash), encode({ userId, familyId, tokenVersion }), "EX", ttlSeconds())
    .set(familyKey(familyId), hash, "EX", ttlSeconds())
    .sadd(userFamiliesKey(userId), familyId)
    .expire(userFamiliesKey(userId), ttlSeconds())
    .exec();
  return token;
}

// KEYS: live, used. ARGV: ttl, now (ms). {1, record} = rotated (the token is now spent), {2, record|spentAtMs} = it was already spent,
// {0} = unknown.
const ROTATE = `
local v = redis.call('GET', KEYS[1])
if v then
  redis.call('DEL', KEYS[1])
  redis.call('SET', KEYS[2], v .. '|' .. ARGV[2], 'EX', ARGV[1])
  return {1, v}
end
local u = redis.call('GET', KEYS[2])
if u then return {2, u} end
return {0}
`;

export type RotateResult =
  | { status: "ok"; record: RefreshRecord }
  /** `spentMsAgo`: how long ago the token was spent. */
  | { status: "reused"; record: RefreshRecord; spentMsAgo: number }
  | { status: "unknown" };

/** Spends a refresh token, atomically. "ok" means it was live and is now spent; "reused" means it was already spent. */
export async function rotateRefreshToken(token: string, nowMs: number = Date.now()): Promise<RotateResult> {
  const hash = hashOf(token);
  const result = (await getRedis().eval(ROTATE, 2, liveKey(hash), usedKey(hash), ttlSeconds(), nowMs)) as [number, string?];
  if (result[0] === 0 || !result[1]) return { status: "unknown" };
  if (result[0] === 1) return { status: "ok", record: parse(result[1]) };
  const spentAt = Number(result[1].split("|")[3]);
  return { status: "reused", record: parse(result[1]), spentMsAgo: Number.isFinite(spentAt) ? Math.max(0, nowMs - spentAt) : Number.POSITIVE_INFINITY };
}

// ---------- the grace window ----------

/**
 * What a rotation leaves behind for REFRESH_REUSE_GRACE_SECONDS, keyed by the token it spent: the token that replaced it and when the
 * access token issued with it expires. A spent token presented inside the window (two tabs, a double reload, a lost response) is answered
 * with exactly that session again - the same refresh token, an access token that dies when the first one does - so nothing is extended and
 * nothing new is minted. It is stored encrypted (security/crypto.ts), like every secret kept in a database, and it is gone when the window closes.
 */
export interface RotationGrace {
  next: string;
  /** Unix seconds: when the access token issued with `next` expires. */
  accessExp: number;
}
const graceKey = (hash: string) => `refresh_grace:{${hash}}`;
const GRACE_CONTEXT = "refresh_grace";

export async function rememberRotation(spentToken: string, grace: RotationGrace, windowSeconds: number): Promise<void> {
  await getRedis().set(graceKey(hashOf(spentToken)), encryptJson(grace, GRACE_CONTEXT), "EX", windowSeconds);
}

export async function recallRotation(spentToken: string): Promise<RotationGrace | null> {
  const stored = await getRedis().get(graceKey(hashOf(spentToken)));
  if (!stored) return null;
  try {
    return decryptJson<RotationGrace>(stored, GRACE_CONTEXT);
  } catch {
    return null;
  }
}

/** How long a live token has left, in milliseconds (null when it is not live): a replayed session keeps the life it had. */
export async function remainingLifeMs(token: string): Promise<number | null> {
  const ms = await getRedis().pttl(liveKey(hashOf(token)));
  return ms > 0 ? ms : null;
}

/** Whether a session family still has a live token (it has not been revoked or run out). */
export async function familyIsLive(familyId: string): Promise<boolean> {
  return (await getRedis().exists(familyKey(familyId))) === 1;
}

/** The live record behind a token, without spending it (logout, change-password: which family is this?). */
export async function peekRefreshToken(token: string): Promise<RefreshRecord | null> {
  const value = await getRedis().get(liveKey(hashOf(token)));
  return value ? parse(value) : null;
}

/** Ends one session family: its live token stops working. */
export async function revokeFamily(userId: string, familyId: string): Promise<void> {
  const redis = getRedis();
  const hash = await redis.get(familyKey(familyId));
  const pipeline = redis.multi();
  if (hash) pipeline.del(liveKey(hash));
  pipeline.del(familyKey(familyId)).srem(userFamiliesKey(userId), familyId);
  await pipeline.exec();
}

/** Ends every session the user has. */
export async function revokeAllFamilies(userId: string): Promise<void> {
  const families = await getRedis().smembers(userFamiliesKey(userId));
  for (const familyId of families) await revokeFamily(userId, familyId);
  await getRedis().del(userFamiliesKey(userId));
}
