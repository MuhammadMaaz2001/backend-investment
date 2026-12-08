import { createNotificationWorker } from "./notificationWorker";
import { closeNotificationQueue } from "./notificationQueue";
import { closePaymentChecksQueue, createPaymentChecksWorker, schedulePaymentChecks } from "./paymentChecks";
import { closeProfitAccrualQueue, createProfitAccrualWorker, scheduleProfitAccrualSweep } from "./profitAccrual";
import { closeStatementsQueue, createStatementsWorker, scheduleStatementsSweep } from "./statements";
import { closeStatementBatchesQueue, createStatementBatchesWorker, scheduleStatementBatches } from "./statementBatches";
import { closeReportsQueue, createReportsWorker, scheduleReports } from "./reports";
import { closePayoutBatchesQueue, createPayoutBatchesWorker, schedulePayoutBatchBuild } from "./payoutBatches";
import { closeMaturityQueue, createMaturityWorker, scheduleMaturityPass } from "./maturity";
import { closeNotificationDigestQueue, createNotificationDigestWorker, scheduleNotificationDigest } from "./notificationDigest";
import { startOutboundSweeper } from "../payments/outbound";
import { OUTBOUND_SWEEP_INTERVAL_MS } from "../config/constants";
import { env } from "../config/env";

/**
 * Every background job: the BullMQ workers, their repeating schedules, and the outbound sweeper. Started by the API process itself
 * (src/index.ts, unless RUN_BACKGROUND_JOBS=false) or by the worker process (src/worker.ts); never by the test suite, which imports
 * app.ts and must never send anything or start a worker of its own (tests that need one create it against the isolated test Redis DB).
 * Schedules are upserted by id, so several processes starting together still leave one of each. Returns the function that stops them.
 */
export function startBackgroundJobs(): () => Promise<void> {
  // Notification dispatch (src/notifications/).
  const notificationWorker = createNotificationWorker();

  // Approved refunds, payouts, withdrawals and commissions are sent by this sweeper rather than inside the approval's own transaction:
  // an HTTP call to Airwallex can't be rolled back.
  // A deployment with no Airwallex has no sender at all (and every payment is on the manual rail, which the sender never claims anyway).
  const stopOutboundSweeper = env.AIRWALLEX_CONNECTED ? startOutboundSweeper(OUTBOUND_SWEEP_INTERVAL_MS) : () => {};

  // The 15-minute check for payment records that did not finish (payments/stuckRecords.ts), and the other payment checks.
  const paymentChecksWorker = createPaymentChecksWorker();
  schedulePaymentChecks().catch((err) => console.error("[payments] could not schedule the stuck-records check", err instanceof Error ? err.message : err));

  // Writes a published profit period's distributions and postings (returns/accrual.ts), queued when its approval
  // commits and swept every few minutes so a period is never left unfinished.
  const profitAccrualWorker = createProfitAccrualWorker();
  scheduleProfitAccrualSweep().catch((err) => console.error("[returns] could not schedule the profit-accrual sweep", err instanceof Error ? err.message : err));

  // The daily build of payout lines into a draft batch (payouts/builder.ts). It only builds; a person raises it and another approves it.
  const payoutBatchesWorker = createPayoutBatchesWorker();
  schedulePayoutBatchBuild().catch((err) => console.error("[payouts] could not schedule the daily payout build", err instanceof Error ? err.message : err));

  // The daily maturity pass (maturity/job.ts): the 30-day task for the admins, and marking investments matured on their date.
  const maturityWorker = createMaturityWorker();
  scheduleMaturityPass().catch((err) => console.error("[maturity] could not schedule the daily maturity pass", err instanceof Error ? err.message : err));

  // The admins' daily digest of work emails (notifications/digest.ts), at 04:00 UTC, for the admins who chose it.
  const notificationDigestWorker = createNotificationDigestWorker();
  scheduleNotificationDigest().catch((err) => console.error("[notifications] could not schedule the daily digest", err instanceof Error ? err.message : err));

  // Writes the payout advice of each paid payout (statements/service.ts), queued once the settlement commits and swept every few minutes.
  const statementsWorker = createStatementsWorker();
  scheduleStatementsSweep().catch((err) => console.error("[statements] could not schedule the payout-advice sweep", err instanceof Error ? err.message : err));

  // Statement batches (statements/batches.ts): monthly ones built on the 1st at 03:00 UTC, the week's quarterly and annual ones every Monday at 03:30 UTC;
  // filled one statement at a time, and announced once approved.
  const statementBatchesWorker = createStatementBatchesWorker();
  scheduleStatementBatches().catch((err) => console.error("[statements] could not schedule the statement batches", err instanceof Error ? err.message : err));

  // Monthly and on-demand reports (reports/service.ts): made in the background, stored for download in admin-web.
  const reportsWorker = createReportsWorker();
  scheduleReports().catch((err) => console.error("[reports] could not schedule the monthly reports", err instanceof Error ? err.message : err));

  return async () => {
    stopOutboundSweeper();
    await notificationWorker.close();
    await paymentChecksWorker.close();
    await profitAccrualWorker.close();
    await payoutBatchesWorker.close();
    await maturityWorker.close();
    await notificationDigestWorker.close();
    await statementsWorker.close();
    await statementBatchesWorker.close();
    await reportsWorker.close();
  };
}

/** Closes every queue this process opened, as a producer or for its workers (each is opened on first use; an unopened one is a no-op). */
export async function closeAllQueues(): Promise<void> {
  await closePaymentChecksQueue();
  await closeProfitAccrualQueue();
  await closePayoutBatchesQueue();
  await closeMaturityQueue();
  await closeNotificationDigestQueue();
  await closeStatementsQueue();
  await closeStatementBatchesQueue();
  await closeReportsQueue();
  await closeNotificationQueue();
}
