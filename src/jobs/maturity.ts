import { Queue, Worker } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { MATURITY_JOB_CRON_UTC } from "../config/constants";
import { runMaturityPass } from "../maturity/job";

// The daily maturity pass (maturity/job.ts): tells the admins 30 days ahead and marks investments matured on their date.
// Idempotent, so a repeat or a missed day heals itself. Created on first use, never on import (see lib/queueConnection.ts);
// concurrency 1, so two runs never overlap.

export const MATURITY_QUEUE_NAME = "maturity";
export const MATURITY_SCHEDULER_ID = "maturity-daily-pass";

let queue: Queue | null = null;
let queueConnection: IORedis | null = null;

export function getMaturityQueue(): Queue {
  if (!queue) {
    queueConnection = createQueueConnection();
    queue = new Queue(MATURITY_QUEUE_NAME, { connection: queueConnection });
  }
  return queue;
}

/** Registers the daily build. Safe to call on every start: a scheduler with this id is updated in place. */
export async function scheduleMaturityPass(): Promise<void> {
  await getMaturityQueue().upsertJobScheduler(
    MATURITY_SCHEDULER_ID,
    { pattern: MATURITY_JOB_CRON_UTC, tz: "UTC" },
    { name: "daily-pass", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
}

export async function closeMaturityQueue(): Promise<void> {
  if (!queue) return;
  const closing = queue;
  const closingConnection = queueConnection;
  queue = null;
  queueConnection = null;
  try {
    await closing.waitUntilReady();
  } catch {
    // It never became ready; closing is all that is left to do.
  }
  await closing.close();
  if (closingConnection) await closeQueueConnection(closingConnection);
}

export function createMaturityWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    MATURITY_QUEUE_NAME,
    async () => {
      await runMaturityPass();
    },
    { connection, concurrency: 1 },
  );
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
