import { Worker } from "bullmq";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { dispatchNotification } from "../notifications/dispatch";
import { NOTIFICATION_QUEUE_NAME } from "./notificationQueue";

// Factory, not a module-level singleton — src/index.ts calls this once when the real server
// starts (so `npm run dev`/`start` actually processes jobs), and tests call it themselves
// against the isolated test Redis DB so a job enqueued via a real HTTP request in a test is
// actually picked up and processed, the same as it would be in production. Never auto-started
// on import, so importing this module (e.g. transitively, from a test that only wants
// dispatchNotification) never accidentally starts a worker nobody asked for.
export function createNotificationWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    NOTIFICATION_QUEUE_NAME,
    async (job) => {
      const { notificationId } = job.data as { notificationId: string };
      await dispatchNotification(notificationId);
    },
    { connection, concurrency: 5 },
  );
  // BullMQ does not close a connection it was handed, so this one is closed here once the worker has.
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
