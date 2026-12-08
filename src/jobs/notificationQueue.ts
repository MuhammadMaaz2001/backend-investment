import { Queue } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { NOTIFICATION_JOB_ATTEMPTS, NOTIFICATION_JOB_BACKOFF_MS } from "../config/constants";

export const NOTIFICATION_QUEUE_NAME = "notifications";

// Created on first use, never on import — a module that merely imports this (a test, a script) must not
// open a Redis connection nobody closes. Whatever enqueues owns closing it: closeNotificationQueue().
let queue: Queue | null = null;
let connection: IORedis | null = null;

export function getNotificationQueue(): Queue {
  if (!queue) {
    connection = createQueueConnection();
    queue = new Queue(NOTIFICATION_QUEUE_NAME, { connection });
  }
  return queue;
}

/** True while the queue has been opened and not yet closed — for proving nothing is left open. */
export function isNotificationQueueOpen(): boolean {
  return queue !== null;
}

export async function closeNotificationQueue(): Promise<void> {
  if (!queue) return;
  const closing = queue;
  const closingConnection = connection;
  queue = null;
  connection = null;
  // A queue closed while its own start-up commands are still in flight rejects them ("Connection is closed"),
  // which is how a test file that only just opened one could fail at teardown. Let it finish starting first.
  try {
    await closing.waitUntilReady();
  } catch {
    // It never became ready (Redis unreachable); closing is all that is left to do.
  }
  await closing.close();
  if (closingConnection) await closeQueueConnection(closingConnection);
}

// Called AFTER the transaction that wrote the notification row(s) (via notifications/service.ts's
// notify()/notifyMany()) has committed — never from inside that transaction. This is what makes
// "a notification can never exist for something that didn't happen" hold: if the transaction
// rolls back, this is simply never called, so nothing is ever enqueued for a row that doesn't
// exist. jobId = the notification's own id, so BullMQ itself de-dupes a repeat enqueue call for
// the same notification (e.g. a caller accidentally calling this twice) — a second `add` with an
// id already present in the queue/being processed/completed is a no-op, not a duplicate job.
export async function enqueueDispatch(notificationIds: string[]): Promise<void> {
  if (notificationIds.length === 0) return;
  await getNotificationQueue().addBulk(
    notificationIds.map((id) => ({
      name: "dispatch",
      data: { notificationId: id },
      opts: {
        jobId: id,
        attempts: NOTIFICATION_JOB_ATTEMPTS,
        backoff: { type: "exponential" as const, delay: NOTIFICATION_JOB_BACKOFF_MS },
        removeOnComplete: true,
        removeOnFail: false, // a failed job's record itself is redundant with the notification
        // row's own status=failed/lastError, but keeping it costs nothing and aids debugging.
      },
    })),
  );
}
