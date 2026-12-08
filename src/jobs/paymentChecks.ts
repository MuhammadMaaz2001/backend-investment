import { Queue, Worker } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { AGENT_JOB_CRON_UTC, BANK_VALIDATION_RETRY_INTERVAL_MS, KYC_DOCUMENT_EXPIRY_CRON_UTC, POOL_CHECK_INTERVAL_MS, PROFIT_PERIODS_DUE_CRON_UTC, REVERSE_RECONCILIATION_CRON_UTC, STUCK_RECORD_CHECK_INTERVAL_MS } from "../config/constants";
import { env } from "../config/env";
import { runStuckRecordCheck } from "../payments/stuckRecords";
import { runBankValidationRetry } from "../investors/bank/changes";
import { runReverseReconciliation } from "../payments/reverseReconciliation";
import { runPoolChecks } from "../pools/checks";
import { runAgentDailyPass } from "../agents/passes";
import { runAgentBankValidationRetry } from "../agents/bank";
import { runDocumentExpiryPass } from "../kyc/expiryAlerts";
import { runProfitPeriodsDueCheck } from "../returns/periodsDue";

export const PAYMENT_CHECKS_QUEUE_NAME = "payment-checks";
export const STUCK_RECORDS_SCHEDULER_ID = "stuck-payment-records";
export const BANK_VALIDATION_SCHEDULER_ID = "bank-details-validation";
export const REVERSE_RECONCILIATION_SCHEDULER_ID = "reverse-reconciliation";
export const POOL_CHECKS_SCHEDULER_ID = "pool-checks";
export const AGENT_DAILY_SCHEDULER_ID = "agent-daily-pass";
export const KYC_DOCUMENT_EXPIRY_SCHEDULER_ID = "kyc-document-expiry";
export const PROFIT_PERIODS_DUE_SCHEDULER_ID = "profit-periods-due";

// Created on first use, never on import - importing this module (e.g. through a test) must not open a
// Redis connection nobody closes. Same reasoning as createNotificationWorker in notificationWorker.ts.
let queue: Queue | null = null;
let queueConnection: IORedis | null = null;

export function getPaymentChecksQueue(): Queue {
  if (!queue) {
    queueConnection = createQueueConnection();
    queue = new Queue(PAYMENT_CHECKS_QUEUE_NAME, { connection: queueConnection });
  }
  return queue;
}

/** Registers the repeating stuck-records check, the bank-details validation retry and the daily comparison with Airwallex. Safe to call on every start: a scheduler with this id
 * is updated in place, never duplicated, so several app instances starting together still leave one
 * schedule. */
export async function schedulePaymentChecks(): Promise<void> {
  await getPaymentChecksQueue().upsertJobScheduler(
    STUCK_RECORDS_SCHEDULER_ID,
    { every: STUCK_RECORD_CHECK_INTERVAL_MS },
    { name: "stuck-records", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
  // Investors' bank details saved while Airwallex could not be asked are checked again (and stale
  // unconfirmed changes closed) on this schedule.
  await getPaymentChecksQueue().upsertJobScheduler(
    BANK_VALIDATION_SCHEDULER_ID,
    { every: BANK_VALIDATION_RETRY_INTERVAL_MS },
    { name: "bank-validation", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
  // Pooled investments waiting too long for a pool, and the notices a refund or reversal left unsent (pools/checks.ts).
  await getPaymentChecksQueue().upsertJobScheduler(
    POOL_CHECKS_SCHEDULER_ID,
    { every: POOL_CHECK_INTERVAL_MS },
    { name: "pool-checks", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
  // The daily comparison of our records with Airwallex's (payments/reverseReconciliation.ts). A deployment with no Airwallex has nothing to compare with.
  if (env.AIRWALLEX_CONNECTED) {
    await getPaymentChecksQueue().upsertJobScheduler(
      REVERSE_RECONCILIATION_SCHEDULER_ID,
      { pattern: REVERSE_RECONCILIATION_CRON_UTC, tz: "UTC" },
      { name: "reverse-reconciliation", opts: { removeOnComplete: true, removeOnFail: 20 } },
    );
  }
  // The daily agent pass: licences, capability reviews, links that take effect, clawbacks that waited, and the commission batch build (agents/passes.ts).
  await getPaymentChecksQueue().upsertJobScheduler(
    AGENT_DAILY_SCHEDULER_ID,
    { pattern: AGENT_JOB_CRON_UTC, tz: "UTC" },
    { name: "agent-daily-pass", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
  // The daily KYC/KYB document expiry alerts (kyc/expiryAlerts.ts).
  await getPaymentChecksQueue().upsertJobScheduler(
    KYC_DOCUMENT_EXPIRY_SCHEDULER_ID,
    { pattern: KYC_DOCUMENT_EXPIRY_CRON_UTC, tz: "UTC" },
    { name: "kyc-document-expiry", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
  // The daily profit-periods-due reminder for the payments admins (returns/periodsDue.ts).
  await getPaymentChecksQueue().upsertJobScheduler(
    PROFIT_PERIODS_DUE_SCHEDULER_ID,
    { pattern: PROFIT_PERIODS_DUE_CRON_UTC, tz: "UTC" },
    { name: "profit-periods-due", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
}

export async function closePaymentChecksQueue(): Promise<void> {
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

export function createPaymentChecksWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    PAYMENT_CHECKS_QUEUE_NAME,
    async (job) => {
      if (job.name === "bank-validation") {
        await runBankValidationRetry();
        await runAgentBankValidationRetry();
      } else if (job.name === "agent-daily-pass") await runAgentDailyPass();
      else if (job.name === "kyc-document-expiry") await runDocumentExpiryPass();
      else if (job.name === "profit-periods-due") await runProfitPeriodsDueCheck();
      else if (job.name === "reverse-reconciliation") {
        // Never calls Airwallex on a deployment that has none (a schedule left from before is simply ignored).
        if (env.AIRWALLEX_CONNECTED) await runReverseReconciliation();
      }
      else if (job.name === "pool-checks") await runPoolChecks();
      else await runStuckRecordCheck();
    },
    { connection, concurrency: 1 },
  );
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
