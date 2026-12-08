import { app } from "./app";
import { env, isProduction } from "./config/env";
import { checkRedisServer, closeRedis } from "./lib/redis";
import { logger } from "./lib/logger";
import { closeAllQueues, startBackgroundJobs } from "./jobs/background";
import { applyServerTimeouts } from "./config/serverTimeouts";

// The background jobs (jobs/background.ts) run in this same process unless RUN_BACKGROUND_JOBS=false, so `npm run dev` is one process.
// A deployment runs them in the worker process instead (src/worker.ts; deploy/). Started here, not in app.ts, so the test suite, which
// imports app.ts directly via supertest, never starts a worker or the outbound sweeper.
const stopBackgroundJobs = env.RUN_BACKGROUND_JOBS ? startBackgroundJobs() : null;

const server = app.listen(env.PORT, () => logger.info(`API listening on port ${env.PORT}${stopBackgroundJobs ? ", with the background jobs" : ""}`));
applyServerTimeouts(server, env.REQUEST_TIMEOUT_MS);
// Warns (never stops the app) if Redis is older than 6.2 or, in production, not set to noeviction.
void checkRedisServer(isProduction);

async function shutdown() {
  await stopBackgroundJobs?.();
  await closeAllQueues();
  await closeRedis();
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
