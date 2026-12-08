import { Queue, Worker } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { prisma } from "../lib/prisma";
import { announceBatch, createMonthlyBatch, createPeriodicBatch, findBatchesToAnnounce, findBatchesToBuild, generateBuildingBatch, previousMonth, settleRejectedBatches } from "../statements/batches";
import { periodicCandidates, previousWeek, type WeekPeriod } from "../statements/periodic";
import { addDays, isoDay } from "../payouts/cadence";
import { PERIODIC_STATEMENTS_CATCH_UP_WEEKS, PERIODIC_STATEMENTS_FIRST_WEEK } from "../config/constants";
import { ConflictError } from "../errors/AppError";

// Statement batches (statements/batches.ts). Created on first use, never on import (lib/queueConnection.ts).
//   monthly-build  on the 1st of each month at 03:00 UTC: makes the batch for the month just ended (a second run finds it and does nothing) and queues its build
//   weekly-build   every Monday at 03:30 UTC: the batch of quarterly and annual statements for the week just ended, and any of the last few weeks a
//                  missed run skipped (never a week that already has a batch, a discarded one included, nor one with nothing due)
//   build-batch    fills a monthly or weekly batch one statement at a time; resumable, so a retry carries on where it stopped
//   announce       after the batch is approved: the bell and the email, once per investor
//   sweep          every 5 minutes: re-queues a build that stopped, an announcement that stopped, and settles a rejected batch

export const STATEMENT_BATCHES_QUEUE_NAME = "statement-batches";
export const STATEMENT_BATCHES_MONTHLY_SCHEDULER_ID = "statement-batches-monthly";
export const STATEMENT_BATCHES_SWEEP_SCHEDULER_ID = "statement-batches-sweep";
export const STATEMENT_BATCHES_WEEKLY_SCHEDULER_ID = "statement-batches-weekly";
const MONTHLY_CRON_UTC = "0 3 1 * *";
const WEEKLY_CRON_UTC = "30 3 * * 1";
const SWEEP_EVERY_MS = 5 * 60 * 1000;

let queue: Queue | null = null;
let queueConnection: IORedis | null = null;

export function getStatementBatchesQueue(): Queue {
  if (!queue) {
    queueConnection = createQueueConnection();
    queue = new Queue(STATEMENT_BATCHES_QUEUE_NAME, { connection: queueConnection });
  }
  return queue;
}

/** Adds a job under a fixed id (a repeat is a no-op); a FAILED job of that id is cleared first so it can run again. Never throws. */
async function addOnce(name: string, data: Record<string, unknown>, jobId: string, attempts: number): Promise<void> {
  try {
    const q = getStatementBatchesQueue();
    const existing = await q.getJob(jobId);
    if (existing && (await existing.getState()) === "failed") {
      try {
        await existing.remove();
      } catch {
        // It moved on between the check and the removal: leave it; the add below is then a no-op.
      }
    }
    await q.add(name, data, { jobId, attempts, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: true, removeOnFail: 50 });
  } catch (err) {
    console.error(`[statements] could not queue ${name}`, err instanceof Error ? err.message : err);
  }
}

export const buildJobId = (batchId: string, generation: number) => `statement-build-${batchId}-${generation}`;
export const announceJobId = (batchId: string) => `statement-announce-${batchId}`;

export const enqueueStatementBuild = (batchId: string, generation: number) => addOnce("build-batch", { batchId }, buildJobId(batchId, generation), 3);
export const enqueueStatementAnnounce = (batchId: string) => addOnce("announce", { batchId }, announceJobId(batchId), 8);

export async function scheduleStatementBatches(): Promise<void> {
  const q = getStatementBatchesQueue();
  await q.upsertJobScheduler(STATEMENT_BATCHES_MONTHLY_SCHEDULER_ID, { pattern: MONTHLY_CRON_UTC, tz: "UTC" }, { name: "monthly-build", opts: { removeOnComplete: true, removeOnFail: 20 } });
  await q.upsertJobScheduler(STATEMENT_BATCHES_WEEKLY_SCHEDULER_ID, { pattern: WEEKLY_CRON_UTC, tz: "UTC" }, { name: "weekly-build", opts: { removeOnComplete: true, removeOnFail: 20 } });
  await q.upsertJobScheduler(STATEMENT_BATCHES_SWEEP_SCHEDULER_ID, { every: SWEEP_EVERY_MS }, { name: "sweep", opts: { removeOnComplete: true, removeOnFail: 20 } });
}

/** The monthly job: the batch for the month just ended, then its build. Safe to run twice. */
export async function runMonthlyBuild(now: Date = new Date()): Promise<{ batchId: string | null }> {
  const month = previousMonth(now);
  try {
    const batch = await createMonthlyBatch(null, month);
    await enqueueStatementBuild(batch.id, batch.generation);
    return { batchId: batch.id };
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
    // Already made (a repeat run, or an admin built it): make sure its build is queued, which the sweep would also do.
    const existing = await prisma.statementBatch.findFirst({ where: { kind: "monthly", periodStart: new Date(`${month}-01T00:00:00.000Z`), status: { not: "discarded" } }, select: { id: true, generation: true } });
    if (existing) await enqueueStatementBuild(existing.id, existing.generation);
    return { batchId: existing?.id ?? null };
  }
}

/**
 * The weekly job: a batch of quarterly and annual statements for each finished week, from the last week back over PERIODIC_STATEMENTS_CATCH_UP_WEEKS
 * (so a run that was missed is made up), never before PERIODIC_STATEMENTS_FIRST_WEEK. A week that already has a batch of its own (a discarded one
 * included: an admin threw it away on purpose and builds it again by hand) or has nothing due gets none. Safe to run twice. Returns the batches made.
 */
export async function runWeeklyBuild(now: Date = new Date(), firstWeek: string = PERIODIC_STATEMENTS_FIRST_WEEK): Promise<string[]> {
  const last = previousWeek(now);
  const floor = new Date(`${firstWeek}T00:00:00.000Z`);
  const made: string[] = [];
  for (let back = PERIODIC_STATEMENTS_CATCH_UP_WEEKS - 1; back >= 0; back -= 1) {
    const start = addDays(last.start, -7 * back);
    if (start.getTime() < floor.getTime()) continue;
    const week: WeekPeriod = { start, end: addDays(start, 6) };
    if (await prisma.statementBatch.findFirst({ where: { kind: "periodic", periodStart: week.start }, select: { id: true } })) continue;
    if ((await periodicCandidates(week)).length === 0) continue;
    try {
      const batch = await createPeriodicBatch(null, isoDay(week.start));
      await enqueueStatementBuild(batch.id, batch.generation);
      made.push(batch.id);
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err; // made meanwhile by an admin or a second run
    }
  }
  return made;
}

export async function runStatementBatchesSweep(): Promise<void> {
  await settleRejectedBatches();
  for (const b of await findBatchesToBuild()) await enqueueStatementBuild(b.id, b.generation);
  for (const id of await findBatchesToAnnounce()) await enqueueStatementAnnounce(id);
}

export async function closeStatementBatchesQueue(): Promise<void> {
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

export function createStatementBatchesWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    STATEMENT_BATCHES_QUEUE_NAME,
    async (job) => {
      if (job.name === "monthly-build") {
        await runMonthlyBuild();
        return;
      }
      if (job.name === "weekly-build") {
        await runWeeklyBuild();
        return;
      }
      if (job.name === "sweep") {
        await runStatementBatchesSweep();
        return;
      }
      if (job.name === "announce") {
        await announceBatch((job.data as { batchId: string }).batchId);
        return;
      }
      await generateBuildingBatch((job.data as { batchId: string }).batchId);
    },
    { connection, concurrency: 2 },
  );
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
