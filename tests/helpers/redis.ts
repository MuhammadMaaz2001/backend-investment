import { getRedis } from "../../src/lib/redis";

// Safe by construction — `redis` is built from REDIS_URL, which tests/setup.ts has already
// guarded (assertTestRedisUrl) to be a non-zero logical DB index before this ever runs, so
// this FLUSHDB can never reach dev's Redis database (index 0).
export async function resetRedis(): Promise<void> {
  await getRedis().flushdb();
}
