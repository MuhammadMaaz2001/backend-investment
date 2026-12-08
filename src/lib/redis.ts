import Redis from "ioredis";
import { env } from "../config/env";
import { logger } from "./logger";

// Created on first use, never on import: importing a module that happens to use Redis (a test, a script,
// anything that loads the app without serving it) must not open a connection nobody closes. Whatever
// opens it owns closing it with closeRedis() — the server on shutdown, the test suite after each file.
let client: Redis | null = null;

export function getRedis(): Redis {
  if (!client) {
    client = new Redis(env.REDIS_URL);
    client.on("error", (err) => console.error("Redis error:", err.message));
  }
  return client;
}

/** True while a connection has been opened and not yet closed — for proving nothing is left open. */
export function isRedisOpen(): boolean {
  return client !== null;
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  const closing = client;
  client = null;
  try {
    await closing.quit();
  } catch {
    closing.disconnect();
  }
}

/**
 * The Redis server this app expects is 6.2 or newer (production runs 7, with maxmemory-policy noeviction: a key that holds a
 * refresh token, a one-time code or an attempt counter must never be evicted to make room). Everything here also works on older
 * servers - the refresh-token rotation is a Lua script rather than the 6.2 GETDEL command - so an old version is only a warning.
 * Returns the sentence to log, or null when the version is fine / unknown.
 */
export function redisVersionWarning(version: string | undefined): string | null {
  const match = version?.match(/^(\d+)\.(\d+)/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major > 6 || (major === 6 && minor >= 2)) return null;
  return `Redis ${version} is older than 6.2. This is fine for development; production must run Redis 7 with maxmemory-policy noeviction.`;
}

/** Logs a warning if the connected Redis is older than 6.2, or (where it can be read) does not use maxmemory-policy noeviction in production. Never throws. */
export async function checkRedisServer(isProduction: boolean): Promise<void> {
  try {
    const info = await getRedis().info("server");
    const warning = redisVersionWarning(/redis_version:(\S+)/.exec(info)?.[1]);
    if (warning) logger.warn(warning);
    if (isProduction) {
      const policy = (await getRedis().config("GET", "maxmemory-policy").catch(() => null)) as string[] | null;
      if (policy && policy[1] && policy[1] !== "noeviction") {
        logger.warn(`Redis maxmemory-policy is "${policy[1]}"; it must be noeviction so session, code and counter keys are never evicted.`);
      }
    }
  } catch (err) {
    logger.warn({ err }, "[redis] could not read the server version");
  }
}
