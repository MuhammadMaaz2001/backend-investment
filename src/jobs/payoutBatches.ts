import { Queue, Worker } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { PAYOUT_BATCH_BUILD_CRON_UTC } from "../config/constants";
import { buildPayoutBatch } from "../payouts/builder";

// The daily payout build: finds every investment whose payout is due and builds its line into the one open draft
// batch (payouts/builder.ts, idempotent: running it twice builds nothing twice). It never raises or approves
// anything: a person raises the draft and a different one approves it. Created on first use, never on import
// (see lib/queueConnection.ts); concurrency 1, so two runs never overlap.

export const PAYOUT_BATCHES_QUEUE_NAME = "payout-batches";
export const PAYOUT_BATCHES_SCHEDULER_ID = "payout-batches-build";

let queue: Queue | null = null;
let queueConnection: IORedis | null = null;

export function getPayoutBatchesQueue(): Queue {
  if (!queue) {
    queueConnection = createQueueConnection();
    queue = new Queue(PAYOUT_BATCHES_QUEUE_NAME, { connection: queueConnection });
  }
  return queue;
}

/** Registers the daily build. Safe to call on every start: a scheduler with this id is updated in place. */
export async function schedulePayoutBatchBuild(): Promise<void> {
  await getPayoutBatchesQueue().upsertJobScheduler(
    PAYOUT_BATCHES_SCHEDULER_ID,
    { pattern: PAYOUT_BATCH_BUILD_CRON_UTC, tz: "UTC" },
    { name: "build", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
}

export async function closePayoutBatchesQueue(): Promise<void> {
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

export function createPayoutBatchesWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    PAYOUT_BATCHES_QUEUE_NAME,
    async () => {
      await buildPayoutBatch({ source: "scheduled" });
    },
    { connection, concurrency: 1 },
  );
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
