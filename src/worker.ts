// The worker process: every background job (jobs/background.ts) and no HTTP server. A deployment runs it beside the API, whose
// RUN_BACKGROUND_JOBS is then false; in development `npm run dev` runs both in one process and this file is not needed.
//
// The app is loaded (never listened on) so this process registers exactly what the API does: every approval action, settlement and
// outbound hook registers itself when its module loads (app.ts imports them), and a job executing one must find it registered.
import "./app";
import { isProduction } from "./config/env";
import { prisma } from "./lib/prisma";
import { checkRedisServer, closeRedis } from "./lib/redis";
import { logger } from "./lib/logger";
import { closeAllQueues, startBackgroundJobs } from "./jobs/background";

const stopBackgroundJobs = startBackgroundJobs();
logger.info("Worker started: background jobs running");
void checkRedisServer(isProduction);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await stopBackgroundJobs();
  await closeAllQueues();
  await closeRedis();
  await prisma.$disconnect();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
