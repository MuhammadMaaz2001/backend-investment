import IORedis from "ioredis";
import { env } from "../config/env";

// BullMQ requires its own connection with maxRetriesPerRequest:null (it manages retries/
// blocking itself) — can't reuse lib/redis.ts's plain `redis` export, which has ioredis's
// normal (finite) retry behavior. One connection shared by every BullMQ Queue/Worker in this
// process, same as lib/redis.ts is the one shared connection for everything else.
export function createQueueConnection(): IORedis {
  return new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });
}

/**
 * BullMQ never closes a connection it was handed (only one it created itself), so `queue.close()` and
 * `worker.close()` leave this one open — a leaked handle that keeps the process alive and is torn down
 * mid-command at exit ("Connection is closed"). Whoever creates a connection closes it, after the queue or
 * worker using it has closed.
 */
export async function closeQueueConnection(connection: IORedis): Promise<void> {
  try {
    await connection.quit();
  } catch {
    connection.disconnect();
  }
}
