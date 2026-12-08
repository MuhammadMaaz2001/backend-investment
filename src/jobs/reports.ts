import { Queue, Worker } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { createMonthlyReports, findReportsToGenerate, generateReport } from "../reports/service";

// Reports (reports/service.ts). Created on first use, never on import (lib/queueConnection.ts).
//   monthly-reports  on the 1st of each month at 04:00 UTC: one report of each kind for the month just ended (a second run makes none) and queues them
//   generate         makes the files of one report; 3 tries, then it is failed and the person who asked (or the payments admins) are told
//   sweep            every 5 minutes: re-queues a report nobody is making

export const REPORTS_QUEUE_NAME = "reports";
export const REPORTS_MONTHLY_SCHEDULER_ID = "reports-monthly";
export const REPORTS_SWEEP_SCHEDULER_ID = "reports-sweep";
const MONTHLY_CRON_UTC = "0 4 1 * *";
const SWEEP_EVERY_MS = 5 * 60 * 1000;

let queue: Queue | null = null;
let queueConnection: IORedis | null = null;

export function getReportsQueue(): Queue {
  if (!queue) {
    queueConnection = createQueueConnection();
    queue = new Queue(REPORTS_QUEUE_NAME, { connection: queueConnection });
  }
  return queue;
}

export const reportJobId = (reportId: string) => `report-${reportId}`;

/** Queues one report under a fixed id (a repeat is a no-op; a failed job of that id is cleared first). Never throws: the sweep finds it otherwise. */
export async function enqueueReportGeneration(reportId: string): Promise<void> {
  try {
    const q = getReportsQueue();
    const jobId = reportJobId(reportId);
    const existing = await q.getJob(jobId);
    if (existing && (await existing.getState()) === "failed") {
      try {
        await existing.remove();
      } catch {
        // It moved on between the check and the removal: leave it; the add below is then a no-op.
      }
    }
    await q.add("generate", { reportId }, { jobId, attempts: 3, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: true, removeOnFail: 50 });
  } catch (err) {
    console.error("[reports] could not queue a report", err instanceof Error ? err.message : err);
  }
}

export async function scheduleReports(): Promise<void> {
  const q = getReportsQueue();
  await q.upsertJobScheduler(REPORTS_MONTHLY_SCHEDULER_ID, { pattern: MONTHLY_CRON_UTC, tz: "UTC" }, { name: "monthly-reports", opts: { removeOnComplete: true, removeOnFail: 20 } });
  await q.upsertJobScheduler(REPORTS_SWEEP_SCHEDULER_ID, { every: SWEEP_EVERY_MS }, { name: "sweep", opts: { removeOnComplete: true, removeOnFail: 20 } });
}

export async function runMonthlyReports(now: Date = new Date()): Promise<string[]> {
  const ids = await createMonthlyReports(now);
  for (const id of ids) await enqueueReportGeneration(id);
  return ids;
}

export async function runReportsSweep(): Promise<void> {
  for (const id of await findReportsToGenerate()) await enqueueReportGeneration(id);
}

export async function closeReportsQueue(): Promise<void> {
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

export function createReportsWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    REPORTS_QUEUE_NAME,
    async (job) => {
      if (job.name === "monthly-reports") {
        await runMonthlyReports();
        return;
      }
      if (job.name === "sweep") {
        await runReportsSweep();
        return;
      }
      await generateReport((job.data as { reportId: string }).reportId);
    },
    { connection, concurrency: 2 },
  );
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
