import { Queue, Worker } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { PROFIT_ACCRUAL_SWEEP_INTERVAL_MS } from "../config/constants";
import { accruePeriod, findPeriodsAwaitingAccrual } from "../returns/accrual";
import { finishEarlyExitSettlements } from "../maturity/earlyExit";
import { runStuckPeriodCheck } from "../returns/stuckPeriods";

// The profit-accrual job: writes the distributions of a published profit period and their postings
// (returns/accrual.ts, idempotent). Two ways in, so a period can never be left half done:
//   - `accrue`: enqueued once the publishing approval has COMMITTED (the approvals framework's afterCommit
//     hook), with jobId `profit-accrual-<periodId>` so a repeat enqueue is a no-op (a FAILED job with that id is removed first);
//   - `sweep`: a repeating backstop that hands every published-but-unfinished period back to `accrue`. It is
//     what covers an enqueue that was lost (Redis down at the moment of approval).
// Concurrency 1, on purpose: two periods accruing at once would take the platform's ledger accounts in
// competing orders. Created on first use, never on import (see lib/queueConnection.ts).

export const PROFIT_ACCRUAL_QUEUE_NAME = "profit-accrual";
export const PROFIT_ACCRUAL_SWEEP_SCHEDULER_ID = "profit-accrual-sweep";

let queue: Queue | null = null;
let queueConnection: IORedis | null = null;

export function getProfitAccrualQueue(): Queue {
  if (!queue) {
    queueConnection = createQueueConnection();
    queue = new Queue(PROFIT_ACCRUAL_QUEUE_NAME, { connection: queueConnection });
  }
  return queue;
}

export const accrualJobId = (periodId: string) => `profit-accrual-${periodId}`;

/**
 * Queues the accrual of a published period. A second call for the same period while one is waiting or running is a
 * no-op (the fixed job id). A job that has FAILED (all its attempts used) is removed first and added afresh: the queue
 * keeps failed jobs for inspection (removeOnFail), and BullMQ ignores an add whose id already exists, so without this
 * the sweep could never bring a period back once its retries were spent. Only a failed job is ever removed - never one
 * that is waiting, delayed or active.
 */
export async function enqueueAccrual(periodId: string): Promise<void> {
  const queue = getProfitAccrualQueue();
  const jobId = accrualJobId(periodId);
  const existing = await queue.getJob(jobId);
  if (existing && (await existing.getState()) === "failed") {
    try {
      await existing.remove();
    } catch {
      // It moved on (or is locked) between the check and the removal: leave it; the add below is then a no-op.
    }
  }
  await queue.add(
    "accrue",
    { periodId },
    { jobId, attempts: 8, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: true, removeOnFail: 50 },
  );
}

export async function scheduleProfitAccrualSweep(): Promise<void> {
  await getProfitAccrualQueue().upsertJobScheduler(
    PROFIT_ACCRUAL_SWEEP_SCHEDULER_ID,
    { every: PROFIT_ACCRUAL_SWEEP_INTERVAL_MS },
    { name: "sweep", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
}

/** Hands every published period whose accrual has not finished to the `accrue` job. Returns how many. */
export async function runAccrualSweep(): Promise<number> {
  const waiting = await findPeriodsAwaitingAccrual();
  for (const p of waiting) await enqueueAccrual(p.id);
  await runStuckPeriodCheck();
  return waiting.length;
}

export async function closeProfitAccrualQueue(): Promise<void> {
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

export function createProfitAccrualWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    PROFIT_ACCRUAL_QUEUE_NAME,
    async (job) => {
      if (job.name === "sweep") {
        await runAccrualSweep();
        return;
      }
      const outcome = await accruePeriod((job.data as { periodId: string }).periodId);
      // An earlier period is still being accrued: fail this attempt so the backoff brings it back later.
      if (outcome === "waiting_for_earlier_period") throw new Error("An earlier profit period of this package is not fully accrued yet.");
      // A period just finished: an approved early exit may have been waiting for exactly this one. A failure here is the daily pass's to retry.
      if (outcome === "accrued") await finishEarlyExitSettlements().catch((err) => console.error("[maturity] could not complete early exit settlements", err instanceof Error ? err.message : err));
    },
    { connection, concurrency: 1 },
  );
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
