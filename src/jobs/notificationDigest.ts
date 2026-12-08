import { Queue, Worker } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { ADMIN_DIGEST_CRON_UTC, NOTIFICATION_MAX_ATTEMPTS } from "../config/constants";
import { runAdminDigests } from "../notifications/digest";

// The admins' daily digest (notifications/digest.ts), at ADMIN_DIGEST_CRON_UTC. Idempotent, so a repeat or a missed day heals itself; a
// run whose sends failed throws and is retried (with backoff) up to the same limit a single email has. Created on first use, never on
// import (see lib/queueConnection.ts); concurrency 1, so two runs never overlap.

export const NOTIFICATION_DIGEST_QUEUE_NAME = "notification-digest";
export const NOTIFICATION_DIGEST_SCHEDULER_ID = "notification-digest-daily";

let queue: Queue | null = null;
let queueConnection: IORedis | null = null;

export function getNotificationDigestQueue(): Queue {
  if (!queue) {
    queueConnection = createQueueConnection();
    queue = new Queue(NOTIFICATION_DIGEST_QUEUE_NAME, { connection: queueConnection });
  }
  return queue;
}

/** Registers the daily run. Safe to call on every start: a scheduler with this id is updated in place. */
export async function scheduleNotificationDigest(): Promise<void> {
  await getNotificationDigestQueue().upsertJobScheduler(
    NOTIFICATION_DIGEST_SCHEDULER_ID,
    { pattern: ADMIN_DIGEST_CRON_UTC, tz: "UTC" },
    { name: "daily-digest", opts: { attempts: NOTIFICATION_MAX_ATTEMPTS, backoff: { type: "exponential", delay: 60_000 }, removeOnComplete: true, removeOnFail: 20 } },
  );
}

export async function closeNotificationDigestQueue(): Promise<void> {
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

export function createNotificationDigestWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    NOTIFICATION_DIGEST_QUEUE_NAME,
    async () => {
      await runAdminDigests();
    },
    { connection, concurrency: 1 },
  );
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
