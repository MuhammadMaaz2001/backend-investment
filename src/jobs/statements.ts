import { Queue, Worker } from "bullmq";
import type IORedis from "ioredis";
import { closeQueueConnection, createQueueConnection } from "../lib/queueConnection";
import { STATEMENT_SWEEP_INTERVAL_MS } from "../config/constants";
import { findPaidPayoutsWithoutAdvice, generatePayoutAdvice } from "../statements/service";
import { findMaturityStatementsMissing, generateMaturityStatement } from "../statements/maturity";
import {
  findInvestmentCertificatesMissing,
  findSigningCertificatesMissing,
  findWithdrawalConfirmationsMissing,
  generateInvestmentCertificate,
  generateSigningCertificate,
  generateWithdrawalConfirmation,
} from "../statements/investorDocuments";

// The statements job: writes the payout advice of a paid payout (statements/service.ts, idempotent). Two ways in, so a paid
// payout can never be left without one:
//   - `advice`: enqueued once the transaction that marked the payout paid has COMMITTED (the outbound settlement's
//     afterCompleted hook), with jobId `payout-advice-<payoutId>` so a repeat enqueue is a no-op;
//   - `sweep`: a repeating backstop that hands every paid payout without an advice back to `advice`. It covers an
//     enqueue that was lost (Redis down at the moment of settlement).
//   - `maturity`: the maturity statement of an investment paid out or reinvested in full (statements/maturity.ts), enqueued by whatever
//     might have just completed the last of it (a withdrawal's settlement, a payout's settlement, a reinvestment's activation) with jobId
//     `maturity-statement-<investmentId>`; it writes nothing until the investment is closed out and its payouts are paid, and the sweep finds the rest.
//   - `investment_certificate`, `withdrawal_confirmation`, `signing_certificate`: the investor documents of statements/investorDocuments.ts, enqueued
//     after an activation, a withdrawal's settlement and a signing have committed (jobIds `investment-certificate-<investmentId>`,
//     `withdrawal-confirmation-<paymentId>`, `signing-certificate-<envelopeId>`); the sweep finds any that was missed.
// Created on first use, never on import (see lib/queueConnection.ts).

export const STATEMENTS_QUEUE_NAME = "statements";
export const STATEMENTS_SWEEP_SCHEDULER_ID = "statements-sweep";

let queue: Queue | null = null;
let queueConnection: IORedis | null = null;

export function getStatementsQueue(): Queue {
  if (!queue) {
    queueConnection = createQueueConnection();
    queue = new Queue(STATEMENTS_QUEUE_NAME, { connection: queueConnection });
  }
  return queue;
}

export const adviceJobId = (payoutId: string) => `payout-advice-${payoutId}`;

/** Queues the advice of a paid payout. Never throws: an unreachable queue is logged and the sweep finds the payout later. */
export async function enqueuePayoutAdvice(payoutId: string): Promise<void> {
  try {
    const q = getStatementsQueue();
    const jobId = adviceJobId(payoutId);
    const existing = await q.getJob(jobId);
    if (existing && (await existing.getState()) === "failed") {
      try {
        await existing.remove();
      } catch {
        // It moved on between the check and the removal: leave it; the add below is then a no-op.
      }
    }
    await q.add("advice", { payoutId }, { jobId, attempts: 8, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: true, removeOnFail: 50 });
  } catch (err) {
    console.error("[statements] could not queue a payout advice", err instanceof Error ? err.message : err);
  }
}

export const maturityStatementJobId = (investmentId: string) => `maturity-statement-${investmentId}`;

/** Asks for the maturity statement of an investment. Never throws; a statement that is not due yet is simply not written, and the sweep finds it later. */
export async function enqueueMaturityStatement(investmentId: string): Promise<void> {
  try {
    const q = getStatementsQueue();
    const jobId = maturityStatementJobId(investmentId);
    const existing = await q.getJob(jobId);
    if (existing && (await existing.getState()) === "failed") {
      try {
        await existing.remove();
      } catch {
        // It moved on between the check and the removal: leave it; the add below is then a no-op.
      }
    }
    await q.add("maturity", { investmentId }, { jobId, attempts: 8, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: true, removeOnFail: 50 });
  } catch (err) {
    console.error("[statements] could not queue a maturity statement", err instanceof Error ? err.message : err);
  }
}

/** Queues one job by its id, replacing a failed run of it. Never throws: an unreachable queue is logged and the sweep finds the document later. */
async function enqueueOnce(name: string, jobId: string, data: Record<string, string>, what: string): Promise<void> {
  try {
    const q = getStatementsQueue();
    const existing = await q.getJob(jobId);
    if (existing && (await existing.getState()) === "failed") {
      try {
        await existing.remove();
      } catch {
        // It moved on between the check and the removal: leave it; the add below is then a no-op.
      }
    }
    await q.add(name, data, { jobId, attempts: 8, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: true, removeOnFail: 50 });
  } catch (err) {
    console.error(`[statements] could not queue ${what}`, err instanceof Error ? err.message : err);
  }
}

export const investmentCertificateJobId = (investmentId: string) => `investment-certificate-${investmentId}`;
export const withdrawalConfirmationJobId = (paymentId: string) => `withdrawal-confirmation-${paymentId}`;
export const signingCertificateJobId = (envelopeId: string) => `signing-certificate-${envelopeId}`;

/** The investment confirmation of an investment that has just been activated. */
export function enqueueInvestmentCertificate(investmentId: string): Promise<void> {
  return enqueueOnce("investment_certificate", investmentCertificateJobId(investmentId), { investmentId }, "an investment confirmation");
}

/** The withdrawal confirmation of the payment that has just paid a withdrawal. */
export function enqueueWithdrawalConfirmation(paymentId: string): Promise<void> {
  return enqueueOnce("withdrawal_confirmation", withdrawalConfirmationJobId(paymentId), { paymentId }, "a withdrawal confirmation");
}

/** The signing certificate of an envelope that has just been signed. */
export function enqueueSigningCertificate(envelopeId: string): Promise<void> {
  return enqueueOnce("signing_certificate", signingCertificateJobId(envelopeId), { envelopeId }, "a signing certificate");
}

export async function scheduleStatementsSweep(): Promise<void> {
  await getStatementsQueue().upsertJobScheduler(
    STATEMENTS_SWEEP_SCHEDULER_ID,
    { every: STATEMENT_SWEEP_INTERVAL_MS },
    { name: "sweep", opts: { removeOnComplete: true, removeOnFail: 20 } },
  );
}

/** Hands every document that should exist and doesn't (a paid payout's advice, a closed-out investment's maturity statement, the three investor
 * documents) to its job. Returns how many. */
export async function runStatementsSweep(): Promise<number> {
  const missing = await findPaidPayoutsWithoutAdvice();
  for (const p of missing) await enqueuePayoutAdvice(p.id);
  const closed = await findMaturityStatementsMissing();
  for (const i of closed) await enqueueMaturityStatement(i.id);
  const certificates = await findInvestmentCertificatesMissing();
  for (const i of certificates) await enqueueInvestmentCertificate(i.id);
  const confirmations = await findWithdrawalConfirmationsMissing();
  for (const p of confirmations) await enqueueWithdrawalConfirmation(p.id);
  const signings = await findSigningCertificatesMissing();
  for (const e of signings) await enqueueSigningCertificate(e.id);
  return missing.length + closed.length + certificates.length + confirmations.length + signings.length;
}

export async function closeStatementsQueue(): Promise<void> {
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

export function createStatementsWorker(): Worker {
  const connection = createQueueConnection();
  const worker = new Worker(
    STATEMENTS_QUEUE_NAME,
    async (job) => {
      if (job.name === "sweep") {
        await runStatementsSweep();
        return;
      }
      if (job.name === "maturity") {
        await generateMaturityStatement((job.data as { investmentId: string }).investmentId);
        return;
      }
      if (job.name === "investment_certificate") {
        await generateInvestmentCertificate((job.data as { investmentId: string }).investmentId);
        return;
      }
      if (job.name === "withdrawal_confirmation") {
        await generateWithdrawalConfirmation((job.data as { paymentId: string }).paymentId);
        return;
      }
      if (job.name === "signing_certificate") {
        await generateSigningCertificate((job.data as { envelopeId: string }).envelopeId);
        return;
      }
      await generatePayoutAdvice((job.data as { payoutId: string }).payoutId);
    },
    { connection, concurrency: 2 },
  );
  worker.once("closed", () => void closeQueueConnection(connection));
  return worker;
}
