import { prisma } from "../lib/prisma";
import { getRedis } from "../lib/redis";

/** How long each dependency may take to answer before it counts as unreachable: a health check must answer quickly, never hang. */
export const HEALTH_CHECK_TIMEOUT_MS = 2_000;

export type DependencyState = "ok" | "unreachable";

export interface HealthReport {
  status: "ok" | "unavailable";
  database: DependencyState;
  redis: DependencyState;
}

async function probe(check: () => Promise<unknown>, timeoutMs: number): Promise<DependencyState> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<DependencyState>((resolve) => {
    timer = setTimeout(() => resolve("unreachable"), timeoutMs);
  });
  // The check's failure is handled on the check itself, never by the race: when the timeout wins, the check can still fail later
  // (ioredis gives up on a ping only after its retries), and a rejection nobody handles stops the process.
  const attempt = Promise.resolve()
    .then(check)
    .then(
      (): DependencyState => "ok",
      (): DependencyState => "unreachable",
    );
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether this process can serve: it answers, and the database and Redis both answer within the timeout. Only the state of each is
 * reported, never an address, version or error text.
 */
export async function checkHealth(timeoutMs = HEALTH_CHECK_TIMEOUT_MS): Promise<HealthReport> {
  const [database, redis] = await Promise.all([probe(() => prisma.$queryRaw`SELECT 1`, timeoutMs), probe(() => getRedis().ping(), timeoutMs)]);
  return { status: database === "ok" && redis === "ok" ? "ok" : "unavailable", database, redis };
}
