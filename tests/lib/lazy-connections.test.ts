import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";

// Redis and the BullMQ queues are opened on first use, never when a module is imported (lib/redis.ts,
// jobs/notificationQueue.ts, jobs/paymentChecks.ts). The proof is a fresh Node process: if anything it
// imports leaves a connection open, the process never exits on its own and the run times out. Each script
// ends by itself — there is no process.exit() to hide a handle behind.

const ROOT = path.resolve(__dirname, "../..");
const tsNode = path.resolve(ROOT, "node_modules/ts-node/dist/bin.js");

function runScript(source: string) {
  return spawnSync(process.execPath, [tsNode, "--transpile-only", "-e", source], {
    cwd: ROOT,
    env: { ...process.env },
    encoding: "utf8",
    timeout: 90_000,
  });
}

describe("lazy Redis and queue connections", () => {
  it("importing every module that uses Redis, and the whole app, opens nothing — and the process exits by itself", () => {
    const run = runScript(`
      const redis = require("./src/lib/redis");
      const queue = require("./src/jobs/notificationQueue");
      require("./src/jobs/paymentChecks");
      require("./src/jobs/notificationWorker");
      require("./src/app");
      console.log(JSON.stringify({ redisOpen: redis.isRedisOpen(), queueOpen: queue.isNotificationQueueOpen() }));
    `);
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull(); // not killed by the timeout: nothing kept it alive
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").pop()!)).toEqual({ redisOpen: false, queueOpen: false });
  }, 120_000);

  it("opens on first use, and once closed leaves nothing behind: the process exits by itself", () => {
    const run = runScript(`
      (async () => {
        const redis = require("./src/lib/redis");
        const queue = require("./src/jobs/notificationQueue");
        const checks = require("./src/jobs/paymentChecks");
        const during = {};
        await redis.getRedis().ping();
        during.redisOpen = redis.isRedisOpen();
        await queue.getNotificationQueue().waitUntilReady();
        during.queueOpen = queue.isNotificationQueueOpen();
        await checks.getPaymentChecksQueue().waitUntilReady();
        await checks.closePaymentChecksQueue();
        await queue.closeNotificationQueue();
        await redis.closeRedis();
        console.log(JSON.stringify({ during, after: { redisOpen: redis.isRedisOpen(), queueOpen: queue.isNotificationQueueOpen() } }));
      })();
    `);
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").pop()!)).toEqual({
      during: { redisOpen: true, queueOpen: true },
      after: { redisOpen: false, queueOpen: false },
    });
  }, 120_000);

  it("workers leave nothing behind either: closing one closes its connection, so the process exits by itself", () => {
    const run = runScript(`
      (async () => {
        const notifications = require("./src/jobs/notificationWorker").createNotificationWorker();
        const checks = require("./src/jobs/paymentChecks").createPaymentChecksWorker();
        await Promise.all([notifications.waitUntilReady(), checks.waitUntilReady()]);
        await Promise.all([notifications.close(), checks.close()]);
        console.log("closed");
      })();
    `);
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("closed");
  }, 120_000);

  it("a queue closed straight after it was opened closes cleanly (no 'Connection is closed' left over)", () => {
    const run = runScript(`
      (async () => {
        const queue = require("./src/jobs/notificationQueue");
        queue.getNotificationQueue();
        await queue.closeNotificationQueue();
        console.log("closed");
      })();
    `);
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("closed");
    expect(run.stderr).not.toMatch(/Connection is closed/);
  }, 120_000);
});

describe("the payout batch job", () => {
  it("opens nothing on import, and its queue and worker leave nothing behind once closed", () => {
    const run = runScript(`
      (async () => {
        const jobs = require("./src/jobs/payoutBatches");
        const worker = jobs.createPayoutBatchesWorker();
        await worker.waitUntilReady();
        await jobs.getPayoutBatchesQueue().waitUntilReady();
        await worker.close();
        await jobs.closePayoutBatchesQueue();
        console.log("closed");
      })();
    `);
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("closed");
  }, 120_000);
});

describe("the maturity job", () => {
  it("opens nothing on import, and its queue and worker leave nothing behind once closed", () => {
    const run = runScript(`
      (async () => {
        const jobs = require("./src/jobs/maturity");
        const worker = jobs.createMaturityWorker();
        await worker.waitUntilReady();
        await jobs.getMaturityQueue().waitUntilReady();
        await worker.close();
        await jobs.closeMaturityQueue();
        console.log("closed");
      })();
    `);
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("closed");
  }, 120_000);
});
