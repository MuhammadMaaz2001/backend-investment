import { describe, expect, it, vi } from "vitest";
import { Worker } from "bullmq";
import { prisma } from "../../src/lib/prisma";
import { closeQueueConnection, createQueueConnection } from "../../src/lib/queueConnection";
import { PROFIT_ACCRUAL_QUEUE_NAME, accrualJobId, createProfitAccrualWorker, enqueueAccrual, getProfitAccrualQueue, runAccrualSweep } from "../../src/jobs/profitAccrual";
import { Q1, createActiveFor, createReturnsPackage, publishPeriod, twoAdmins } from "../factories/returns";

// The sweep is the backstop for a lost or failed accrual job. A job whose retries are spent stays in the queue as
// "failed", and BullMQ ignores an add with an id that already exists, so the sweep has to clear a FAILED job before
// adding it again - and only a failed one. (This happened on dev: the payouts migration was missing, all 8 attempts
// failed, and the period stayed unaccrued until the job was retried by hand.)

async function publishedPeriod() {
  const { pkg } = await createReturnsPackage();
  await createActiveFor(pkg.id, { start: "2025-06-01" });
  await createActiveFor(pkg.id, { start: "2025-06-01", fullName: "Bola Adeyemi" });
  const { maker, checker } = await twoAdmins();
  return publishPeriod(maker, checker, pkg.id, Q1, "20");
}

/** A worker whose job always throws: the job ends up failed (one attempt), as it does when every retry is spent. */
async function failTheJob(periodId: string) {
  const queue = getProfitAccrualQueue();
  await queue.remove(accrualJobId(periodId));
  await queue.add("accrue", { periodId }, { jobId: accrualJobId(periodId), attempts: 1, removeOnComplete: true, removeOnFail: 50 });
  const connection = createQueueConnection();
  const failing = new Worker(
    PROFIT_ACCRUAL_QUEUE_NAME,
    async () => {
      throw new Error("The column distributions.payout_id does not exist in the current database.");
    },
    { connection },
  );
  try {
    await vi.waitFor(async () => expect(await (await queue.getJob(accrualJobId(periodId)))!.getState()).toBe("failed"), { timeout: 15000, interval: 100 });
  } finally {
    await failing.close();
    await closeQueueConnection(connection);
  }
}

describe("the sweep recovers a period whose accrual job failed", () => {
  it("a failed job is cleared and re-added by the sweep, and a worker then accrues the period", async () => {
    const { periodId } = await publishedPeriod();
    await failTheJob(periodId);
    const failed = await getProfitAccrualQueue().getJob(accrualJobId(periodId));
    expect(await failed!.getState()).toBe("failed");
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: periodId } })).accrualCompletedAt).toBeNull();

    // Before the fix a plain add here was a silent no-op and the job stayed failed for ever.
    expect(await runAccrualSweep()).toBe(1);
    const requeued = await getProfitAccrualQueue().getJob(accrualJobId(periodId));
    expect(["waiting", "delayed", "active", "prioritized"]).toContain(await requeued!.getState());

    const worker = createProfitAccrualWorker();
    try {
      await vi.waitFor(async () => expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: periodId } })).accrualCompletedAt).not.toBeNull(), { timeout: 15000, interval: 200 });
    } finally {
      await worker.close();
    }
    expect(await prisma.distribution.count({ where: { profitPeriodId: periodId } })).toBe(2);
    expect(await runAccrualSweep()).toBe(0); // done: nothing more to hand back
  });

  it("enqueueing a period again does the same: a failed job is replaced", async () => {
    const { periodId } = await publishedPeriod();
    await failTheJob(periodId);
    await enqueueAccrual(periodId);
    expect(await (await getProfitAccrualQueue().getJob(accrualJobId(periodId)))!.getState()).not.toBe("failed");
  });

  it("never removes a job that is waiting or running", async () => {
    const { periodId } = await publishedPeriod();
    const queue = getProfitAccrualQueue();
    await queue.remove(accrualJobId(periodId));

    // waiting: a second enqueue leaves the very same job
    await enqueueAccrual(periodId);
    const first = await queue.getJob(accrualJobId(periodId));
    await enqueueAccrual(periodId);
    await runAccrualSweep();
    const again = await queue.getJob(accrualJobId(periodId));
    expect(again!.timestamp).toBe(first!.timestamp);
    expect(await again!.getState()).toBe("waiting");

    // running: held open by a worker that has not finished; the sweep and enqueue leave it alone
    const connection = createQueueConnection();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = new Worker(PROFIT_ACCRUAL_QUEUE_NAME, async () => gate, { connection });
    try {
      await vi.waitFor(async () => expect(await (await queue.getJob(accrualJobId(periodId)))!.getState()).toBe("active"), { timeout: 15000, interval: 100 });
      await enqueueAccrual(periodId);
      await runAccrualSweep();
      const running = await queue.getJob(accrualJobId(periodId));
      expect(await running!.getState()).toBe("active");
      expect(running!.timestamp).toBe(first!.timestamp);
    } finally {
      release();
      await slow.close();
      await closeQueueConnection(connection);
    }
  });
});
