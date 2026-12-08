import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { StatementBatch, StatementBatchItem, StatementBatchSeries } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { logger } from "../lib/logger";
import { deleteObject, getPresignedGetUrl, putObject } from "../lib/s3";
import { DOCUMENT_DOWNLOAD_EXPIRY_SECONDS, STATEMENT_BATCH_APPROVER_ROLES, STATEMENT_BATCH_RAISER_ROLES, STATEMENT_CORRECTION_MAX, STATEMENT_FOLLOW_UP_MAX, STATEMENT_ANNOUNCE_CHUNK, SYSTEM_ACTOR_ID } from "../config/constants";
import { AppError, ConflictError, NotFoundError, UnsupportedCharactersError } from "../errors/AppError";
import { registerApprovalAction, NULL_APPROVAL_SUBJECT, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { cancelPendingRequestsInTx, raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { enqueueDispatch, notify } from "../notifications/service";
import type { NotificationEventType } from "../notifications/events";
import { isoDay } from "../payouts/cadence";
import { newKey, sha256 } from "./service";
import { monthKey, monthLabel, monthlyCandidates, parseMonth, previousMonth, renderMonthlyStatement, type MonthPeriod } from "./monthly";
import { parseWeek, periodicCandidates, renderPeriodicStatement, subjectKey, weekKey, weekLabel, type PeriodicKind, type PeriodicSubject } from "./periodic";
import { statementWindowNumbers } from "./windows";
import { BRAND } from "../config/brand";

/**
 * Batches of statements. A statement is made by a job (or an admin), reviewed, approved by ONE admin or the super admin, and only then does an investor
 * see it or hear of it. Nothing about an approved batch ever changes; a mistake found later is fixed by a CORRECTED statement in a new batch, approved
 * the same way, which replaces the original in the investor's documents (the original is kept).
 *
 *   building ──► pending_approval ──(approved)──► approved           (published; the investor's bell and email go out once)
 *      ▲  ▲            │   └──(rejected)──► rejected ─┐
 *      │  └─(reopen)───┘                              │ fix, then raise again
 *      └──────────────────────────────────────────────┘
 *   building | rejected ──► discarded
 *
 * TWO SERIES. `monthly` (Slice 7.5): one statement per investor and calendar month. `periodic`: the quarterly and annual statements of each investment
 * on its own calendar (statements/periodic.ts), one ITEM per investment, kind and window, issued in a weekly batch holding every window that ended in
 * that ISO week.
 *
 * KINDS. `monthly` / `periodic`: everyone the month or week concerns, built by a job one item at a time and resumable. `follow_up`: the items a
 * published batch left out (failed, or excluded by an admin), issued afterwards in a small batch of the same series. `correction`: new versions of
 * statements already published. The small kinds are generated while the request waits (a bounded number).
 *
 * The system raises the approval when a batch is finished, so no admin is its maker and whoever approves it may be the person who started the build.
 * An admin who edits a rejected batch and raises it again is that request's maker (the framework then keeps them from approving it themselves).
 */

type Tx = Prisma.TransactionClient;
const EDITABLE = ["building", "rejected"] as const;
const todayUtc = () => new Date(isoDay(new Date()) + "T00:00:00.000Z");

export interface BatchActor {
  id: string;
  roles: string[];
  ip?: string | null;
}
export const SYSTEM_BATCH_ACTOR: BatchActor = { id: SYSTEM_ACTOR_ID, roles: ["system"] };

/** What one item of a batch is about: an investor's monthly statement, or one investment's quarterly or annual statement for one window. */
export type ItemSubject = { investorId: string } | PeriodicSubject;
const isPeriodic = (s: ItemSubject): s is PeriodicSubject => "investmentId" in s;

/** The item key a batch holds once: the investor in a monthly batch, the investment and kind in a periodic one. */
const itemKey = (i: { investorId: string; investmentId?: string | null; statementKind?: string | null }) =>
  i.investmentId ? subjectKey({ investmentId: i.investmentId, statementKind: i.statementKind! }) : i.investorId;

function subjectOfItem(i: Pick<StatementBatchItem, "investorId" | "investmentId" | "statementKind" | "periodStart" | "periodEnd">): ItemSubject {
  if (!i.investmentId) return { investorId: i.investorId };
  return { investorId: i.investorId, investmentId: i.investmentId, statementKind: i.statementKind as PeriodicKind, periodStart: i.periodStart!, periodEnd: i.periodEnd! };
}

const subjectData = (s: ItemSubject) =>
  isPeriodic(s) ? { investmentId: s.investmentId, statementKind: s.statementKind, periodStart: s.periodStart, periodEnd: s.periodEnd } : {};

const subjectWhere = (batchId: string, s: ItemSubject): Prisma.StatementBatchItemWhereInput =>
  isPeriodic(s) ? { batchId, investmentId: s.investmentId, statementKind: s.statementKind } : { batchId, investorId: s.investorId, investmentId: null };

/** SB-202610-1 for a month's batches; SP-20261019-1 for a week's quarterly and annual ones. */
export const batchReference = (periodStart: Date, sequence: number, series: StatementBatchSeries = "monthly") =>
  series === "periodic" ? `SP-${isoDay(periodStart).replace(/-/g, "")}-${sequence}` : `SB-${isoDay(periodStart).slice(0, 7).replace("-", "")}-${sequence}`;

/** The reference for a new batch: the period and sequence, with a letter added when a discarded batch already used it (a reference is never reused). */
export async function uniqueBatchReference(db: Pick<Tx, "statementBatch">, periodStart: Date, sequence: number, series: StatementBatchSeries = "monthly"): Promise<string> {
  const base = batchReference(periodStart, sequence, series);
  const used = await db.statementBatch.count({ where: { reference: { startsWith: base } } });
  return used === 0 ? base : `${base}${String.fromCharCode(96 + used + 1)}`; // SB-202610-1, then SB-202610-1b, 1c ...
}
const periodOf = (b: { periodStart: Date; periodEnd: Date }): MonthPeriod => ({ start: b.periodStart, end: b.periodEnd });
/** A batch's period as its approval names it: a month ("2026-10") or a week (its Monday), never both. */
const periodFields = (b: { series: StatementBatchSeries; periodStart: Date }) =>
  b.series === "periodic" ? { month: null, week: isoDay(b.periodStart) } : { month: isoDay(b.periodStart).slice(0, 7), week: null };
/** "October 2026", or "the week of 19 October 2026 to 25 October 2026". */
const periodName = (b: { series: StatementBatchSeries; periodStart: Date; periodEnd: Date }) => (b.series === "periodic" ? `the week of ${weekLabel(periodOf(b))}` : monthLabel(periodOf(b)));
const lockKey = (series: StatementBatchSeries, periodStart: Date) =>
  series === "periodic" ? `statement_batch:periodic:${isoDay(periodStart)}` : `statement_batch:${monthKey({ start: periodStart, end: periodStart })}`;

const ERROR_MESSAGES: Record<string, string> = {
  UNSUPPORTED_CHARACTERS: "The investor's name or details use characters a statement cannot print. Correct their details, then regenerate their statement.",
  GENERATION_FAILED: "The statement could not be produced. Try regenerating it; if it fails again, contact the developers.",
};
export const itemErrorMessage = (code: string | null) => (code ? (ERROR_MESSAGES[code] ?? ERROR_MESSAGES.GENERATION_FAILED) : null);

async function lockBatch(tx: Tx, id: string): Promise<StatementBatch> {
  await tx.$queryRaw`SELECT id FROM statement_batches WHERE id = ${id}::uuid FOR UPDATE`;
  const batch = await tx.statementBatch.findUnique({ where: { id } });
  if (!batch) throw new NotFoundError("Statement batch");
  return batch;
}

function assertEditable(batch: StatementBatch, what: string) {
  if (!(EDITABLE as readonly string[]).includes(batch.status)) {
    if (batch.status === "pending_approval") throw new ConflictError(`This batch is waiting for approval, so ${what}. Reopen it first.`);
    if (batch.status === "approved") throw new ConflictError(`This batch has been published and never changes, so ${what}. Issue a corrected statement instead.`);
    throw new ConflictError(`This batch was discarded, so ${what}.`);
  }
}

/** A batch the job is still filling cannot be edited item by item: wait for it, or regenerate the whole batch. */
function assertBuilt(batch: StatementBatch, what: string) {
  if (batch.status === "building" && !batch.builtAt) throw new ConflictError(`The statements are still being prepared, so ${what}. Try again when it has finished.`);
}

// ---------------------------------------------------------------- rejections settle lazily

/** A batch whose request was turned down moves to `rejected` (editable), before anything reads or changes batches. Idempotent. */
export async function settleRejectedBatches(): Promise<void> {
  const rejected = await prisma.$queryRaw<{ id: string }[]>`
    SELECT b.id FROM statement_batches b
    WHERE b.status = 'pending_approval'
      AND EXISTS (SELECT 1 FROM approval_requests a WHERE a.id = b.approval_request_id AND a.status = 'rejected')`;
  for (const { id } of rejected) {
    await prisma.$transaction(async (tx) => {
      const batch = await lockBatch(tx, id);
      if (batch.status !== "pending_approval") return;
      await tx.statementBatch.update({ where: { id }, data: { status: "rejected", updatedAt: new Date() } });
      await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "statement_batch_rejected", entity: "statement_batch", entityId: id, details: { requestId: batch.approvalRequestId } });
    });
  }
}

// ---------------------------------------------------------------- building

async function nextSequence(tx: Tx, series: StatementBatchSeries, periodStart: Date): Promise<number> {
  const top = await tx.statementBatch.aggregate({ where: { series, periodStart, status: { not: "discarded" } }, _max: { sequence: true } });
  return (top._max.sequence ?? 0) + 1;
}

/** Creates the month's batch, empty and `building`. The caller queues the job that fills it. */
export async function createMonthlyBatch(actor: BatchActor | null, month: string): Promise<StatementBatch> {
  const period = parseMonth(month);
  if (period.end.getTime() >= todayUtc().getTime()) throw new AppError(422, "MONTH_NOT_ENDED", "That month has not ended yet. A monthly statement can only be built once the month is over.");
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey("monthly", period.start)}))`;
    const live = await tx.statementBatch.findFirst({ where: { periodStart: period.start, kind: "monthly", status: { not: "discarded" } } });
    if (live) throw new ConflictError(`The statements for ${monthLabel(period)} have already been built (${live.reference}).`);
    const now = new Date();
    const batch = await tx.statementBatch.create({
      data: { id: randomUUID(), reference: await uniqueBatchReference(tx, period.start, 1), kind: "monthly", series: "monthly", periodStart: period.start, periodEnd: period.end, sequence: 1, status: "building", builtBy: actor?.id ?? null, createdAt: now, updatedAt: now },
    });
    await auditLog(tx, { actor: actor?.id ?? SYSTEM_ACTOR_ID, action: "statement_batch_built", entity: "statement_batch", entityId: batch.id, details: { month: monthKey(period), source: actor ? "admin" : "monthly_job" }, ip: actor?.ip ?? undefined });
    return batch;
  });
}

/** Creates a week's batch of quarterly and annual statements, empty and `building` (`week` is its Monday). The caller queues the job that fills it. */
export async function createPeriodicBatch(actor: BatchActor | null, week: string): Promise<StatementBatch> {
  const period = parseWeek(week);
  if (period.end.getTime() >= todayUtc().getTime()) throw new AppError(422, "WEEK_NOT_ENDED", "That week has not ended yet. Its statements can only be built once the week is over.");
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey("periodic", period.start)}))`;
    const live = await tx.statementBatch.findFirst({ where: { periodStart: period.start, kind: "periodic", status: { not: "discarded" } } });
    if (live) throw new ConflictError(`The quarterly and annual statements for the week of ${weekLabel(period)} have already been built (${live.reference}).`);
    const now = new Date();
    const batch = await tx.statementBatch.create({
      data: { id: randomUUID(), reference: await uniqueBatchReference(tx, period.start, 1, "periodic"), kind: "periodic", series: "periodic", periodStart: period.start, periodEnd: period.end, sequence: 1, status: "building", builtBy: actor?.id ?? null, createdAt: now, updatedAt: now },
    });
    await auditLog(tx, { actor: actor?.id ?? SYSTEM_ACTOR_ID, action: "statement_batch_built", entity: "statement_batch", entityId: batch.id, details: { week: weekKey(period), source: actor ? "admin" : "weekly_job" }, ip: actor?.ip ?? undefined });
    return batch;
  });
}

class BatchChanged extends Error {}

export type ItemOutcome = "generated" | "failed" | "exists" | "closed";

interface CorrectionOf {
  statementId: string;
  version: number;
  issuedOn: Date;
  reason: string;
}

/** One investor's monthly statement for the batch (see generateSubjectItem). */
export const generateItem = (batchId: string, investorId: string, correction?: CorrectionOf): Promise<ItemOutcome> => generateSubjectItem(batchId, { investorId }, correction);

/**
 * Makes one statement for the batch and records it as an item, or records why it could not be made. Safe to run twice: a subject that already has an
 * item is left alone. The file is written first and removed again if the row could not be (the batch changed, the item exists).
 */
export async function generateSubjectItem(batchId: string, subject: ItemSubject, correction?: CorrectionOf): Promise<ItemOutcome> {
  const batch = await prisma.statementBatch.findUniqueOrThrow({ where: { id: batchId } });
  const now = new Date();
  const corrected = correction ? { version: correction.version, replacesIssuedOn: correction.issuedOn } : undefined;
  let rendered;
  try {
    rendered = isPeriodic(subject) ? await renderPeriodicStatement(subject, now, corrected) : await renderMonthlyStatement(subject.investorId, periodOf(batch), now, corrected);
  } catch (err) {
    const code = err instanceof UnsupportedCharactersError ? "UNSUPPORTED_CHARACTERS" : "GENERATION_FAILED";
    if (code === "GENERATION_FAILED") logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[statements] a statement could not be produced");
    return recordFailedItem(batchId, subject, code, batch.generation, correction);
  }

  const key = newKey();
  await putObject(key, Buffer.from(rendered.bytes), "application/pdf");
  try {
    const outcome = await prisma.$transaction(async (tx): Promise<ItemOutcome> => {
      const fresh = await lockBatch(tx, batchId);
      if (!(EDITABLE as readonly string[]).includes(fresh.status) || fresh.generation !== batch.generation) throw new BatchChanged();
      if (await tx.statementBatchItem.findFirst({ where: subjectWhere(batchId, subject), select: { id: true } })) return "exists";
      const statement = await tx.statement.create({
        data: {
          investorId: subject.investorId,
          kind: isPeriodic(subject) ? subject.statementKind : "monthly",
          periodStart: isPeriodic(subject) ? subject.periodStart : batch.periodStart,
          periodEnd: isPeriodic(subject) ? subject.periodEnd : batch.periodEnd,
          investmentId: isPeriodic(subject) ? subject.investmentId : null,
          fileKey: key,
          contentHash: sha256(rendered.bytes),
          batchId,
          version: correction ? correction.version : 1,
          supersedesId: correction ? correction.statementId : null,
          generatedAt: now,
        },
      });
      await tx.statementBatchItem.create({
        data: { batchId, investorId: subject.investorId, ...subjectData(subject), status: "generated", statementId: statement.id, supersedesStatementId: correction?.statementId ?? null, correctionReason: correction?.reason ?? null, createdAt: now, updatedAt: now },
      });
      return "generated";
    });
    if (outcome !== "generated") await deleteObject(key).catch(() => undefined);
    return outcome;
  } catch (err) {
    await deleteObject(key).catch(() => undefined);
    if (err instanceof BatchChanged) return "closed";
    throw err;
  }
}

async function recordFailedItem(batchId: string, subject: ItemSubject, code: string, generation: number, correction?: CorrectionOf): Promise<ItemOutcome> {
  return prisma.$transaction(async (tx): Promise<ItemOutcome> => {
    const fresh = await lockBatch(tx, batchId);
    if (!(EDITABLE as readonly string[]).includes(fresh.status) || fresh.generation !== generation) return "closed";
    const now = new Date();
    // skipDuplicates is ON CONFLICT DO NOTHING with no target, so the partial unique indexes (one item per subject) count too.
    const made = await tx.statementBatchItem.createMany({
      data: [{ batchId, investorId: subject.investorId, ...subjectData(subject), status: "failed", errorCode: code, supersedesStatementId: correction?.statementId ?? null, correctionReason: correction?.reason ?? null, createdAt: now, updatedAt: now }],
      skipDuplicates: true,
    });
    return made.count > 0 ? "failed" : "exists";
  });
}

/** The subjects a monthly or periodic batch must hold an item for: every investor of the month, or every window that ended in the week. */
async function candidatesOf(batch: StatementBatch): Promise<ItemSubject[]> {
  if (batch.kind === "monthly") return (await monthlyCandidates(periodOf(batch))).map((investorId) => ({ investorId }));
  if (batch.kind === "periodic") return periodicCandidates(periodOf(batch));
  return [];
}

/**
 * Fills a monthly or periodic batch: one subject at a time, in order, skipping those that already have an item, so a job that stopped carries on
 * where it stopped. Gives up quietly if the batch was changed meanwhile (regenerated or discarded). When everyone is done it finishes the batch.
 */
export async function generateBuildingBatch(batchId: string): Promise<"finished" | "skipped" | "changed"> {
  const batch = await prisma.statementBatch.findUnique({ where: { id: batchId } });
  if (!batch || (batch.kind !== "monthly" && batch.kind !== "periodic") || batch.status !== "building" || batch.builtAt) return "skipped";
  const candidates = await candidatesOf(batch);
  const done = new Set((await prisma.statementBatchItem.findMany({ where: { batchId }, select: { investorId: true, investmentId: true, statementKind: true } })).map(itemKey));
  for (const subject of candidates) {
    if (done.has(itemKey(subject))) continue;
    const current = await prisma.statementBatch.findUnique({ where: { id: batchId }, select: { status: true, generation: true } });
    if (!current || current.status !== "building" || current.generation !== batch.generation) return "changed";
    if ((await generateSubjectItem(batchId, subject)) === "closed") return "changed";
  }
  await finishBatch(batchId, SYSTEM_BATCH_ACTOR, "job");
  return "finished";
}

/** The monthly job's build (kept under its own name for the callers that build only monthly batches). */
export const generateMonthlyBatch = generateBuildingBatch;

// ---------------------------------------------------------------- finishing, raising, publishing

function fingerprintOf(lines: string[]): string {
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex").slice(0, 32);
}

async function batchFingerprint(tx: ApprovalDb, batchId: string): Promise<string> {
  const batch = await tx.statementBatch.findUnique({ where: { id: batchId }, include: { items: { include: { statement: { select: { contentHash: true } } } } } });
  if (!batch) return "missing";
  return fingerprintOf([`${batch.status}:${batch.generation}`, ...batch.items.map((i) => `${itemKey(i)}:${i.status}:${i.statement?.contentHash ?? ""}:${i.errorCode ?? ""}`)]);
}

async function countsOf(db: ApprovalDb, batchId: string) {
  const rows = await db.statementBatchItem.groupBy({ by: ["status"], where: { batchId }, _count: { _all: true } });
  const n = (s: string) => rows.find((r) => r.status === s)?._count._all ?? 0;
  return { generated: n("generated"), failed: n("failed"), excluded: n("excluded") };
}

function readyRemarks(batch: StatementBatch, counts: { generated: number; failed: number; excluded: number }): string {
  const what = batch.series === "periodic" ? (batch.kind === "correction" ? "corrected quarterly and annual statements" : "quarterly and annual statements") : batch.kind === "correction" ? "corrected statements" : "statements";
  // A periodic correction is filed under the week its statements were first issued in, not a week they cover: say so.
  const when = batch.series === "periodic" && batch.kind === "correction" ? `first issued in ${periodName(batch)}` : `for ${periodName(batch)}`;
  return `The ${what} ${when} are ready: ${counts.generated} prepared${counts.failed ? `, ${counts.failed} could not be prepared` : ""}${counts.excluded ? `, ${counts.excluded} left out` : ""}.`;
}

/**
 * Closes the building of a batch and puts it before an approver: `pending_approval` with ONE request. `job`: the build found everything done.
 * `raise`: an admin raises a batch they have edited (or one a rejection sent back). A batch with nothing generated cannot be approved: it goes to
 * `rejected` so it can be fixed or discarded.
 */
export async function finishBatch(batchId: string, actor: BatchActor, mode: "job" | "raise"): Promise<{ outcome: "raised" | "empty" | "skipped"; requestId: string | null }> {
  await settleRejectedBatches();
  const probe = await prisma.statementBatch.findUniqueOrThrow({ where: { id: batchId } });
  const candidates = (probe.kind === "monthly" || probe.kind === "periodic") && mode === "raise" ? (await candidatesOf(probe)).map(itemKey) : null;

  const result = await prisma.$transaction(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    if (mode === "job") {
      if (batch.status !== "building" || batch.builtAt) return { outcome: "skipped" as const, requestId: null, notificationIds: [] as string[], afterCommit: undefined };
    } else {
      assertEditable(batch, "it cannot be raised");
      if (batch.status === "building" && !batch.builtAt) throw new ConflictError("The statements are still being prepared. Raise the batch when it has finished.");
    }
    const counts = await countsOf(tx, batchId);
    const now = new Date();
    if (counts.generated === 0) {
      await tx.statementBatch.update({ where: { id: batchId }, data: { status: "rejected", builtAt: batch.builtAt ?? now, updatedAt: now } });
      await auditLog(tx, { actor: actor.id, action: "statement_batch_empty", entity: "statement_batch", entityId: batchId, details: { failed: counts.failed, excluded: counts.excluded }, ip: actor.ip ?? undefined });
      return { outcome: "empty" as const, requestId: null, notificationIds: [] as string[], afterCommit: undefined };
    }
    if (candidates) {
      const have = new Set((await tx.statementBatchItem.findMany({ where: { batchId }, select: { investorId: true, investmentId: true, statementKind: true } })).map(itemKey));
      const missing = candidates.filter((key) => !have.has(key)).length;
      if (missing > 0) {
        if (batch.series === "periodic") throw new ConflictError(`${missing} statement${missing === 1 ? "" : "s"} due in this week ${missing === 1 ? "has" : "have"} not been prepared and ${missing === 1 ? "is" : "are"} not marked as left out. Regenerate the batch, or leave ${missing === 1 ? "it" : "them"} out with a reason.`);
        throw new ConflictError(`${missing} investor${missing === 1 ? "" : "s"} in this batch ${missing === 1 ? "has" : "have"} no statement and ${missing === 1 ? "is" : "are"} not marked as left out. Regenerate the batch, or leave them out with a reason.`);
      }
    }
    const requestId = randomUUID();
    await tx.statementBatch.update({ where: { id: batchId }, data: { status: "pending_approval", approvalRequestId: requestId, builtAt: batch.builtAt ?? now, updatedAt: now } });
    const raised = await raiseApprovalRequestInTx(
      tx,
      actor.id,
      actor.roles,
      {
        requestId,
        entityType: "statement_batch",
        action: "publish",
        entityId: batchId,
        payload: { batchId, reference: batch.reference, kind: batch.kind, series: batch.series, ...periodFields(batch), ...counts },
        remarks: readyRemarks(batch, counts),
      },
      { ip: actor.ip },
    );
    await auditLog(tx, { actor: actor.id, action: "statement_batch_raised", entity: "statement_batch", entityId: batchId, details: { requestId, ...counts }, ip: actor.ip ?? undefined });
    return { outcome: "raised" as const, requestId, notificationIds: raised.notificationIds, afterCommit: raised.afterCommit };
  });
  if (result.outcome === "skipped") return { outcome: "skipped", requestId: null };
  await enqueueDispatch(result.notificationIds);
  await runAfterCommit(result.afterCommit);
  return { outcome: result.outcome, requestId: result.requestId };
}

/** The admin raises a batch again after changing it, or after a rejection. */
export async function raiseBatch(actor: BatchActor, batchId: string) {
  const result = await finishBatch(batchId, actor, "raise");
  if (result.outcome === "empty") throw new ConflictError("No statement in this batch could be prepared, so there is nothing to approve. Fix the problems and regenerate the statements first.");
  return result;
}

/** Takes a batch back from the approvers so it can be changed (withdraws its request). Only before it is approved. */
export async function reopenBatch(actor: BatchActor, batchId: string): Promise<void> {
  await settleRejectedBatches();
  await prisma.$transaction(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    if (batch.status === "rejected" || batch.status === "building") throw new ConflictError("This batch is already open for changes.");
    if (batch.status !== "pending_approval") assertEditable(batch, "it cannot be reopened");
    await cancelPendingRequestsInTx(tx, { entityType: "statement_batch", action: "publish", entityId: batchId }, "The batch was reopened to be changed.", actor.id);
    await tx.statementBatch.update({ where: { id: batchId }, data: { status: "building", approvalRequestId: null, updatedAt: new Date() } });
    await auditLog(tx, { actor: actor.id, action: "statement_batch_reopened", entity: "statement_batch", entityId: batchId, ip: actor.ip ?? undefined });
  });
}

// ---------------------------------------------------------------- changing a batch before it is approved

/** Which item an admin means: an investor (a monthly batch only, where they have one item) or the item itself. */
export interface ItemRef {
  investorId?: string;
  itemId?: string;
}

async function findItem(tx: Tx, batch: StatementBatch, ref: ItemRef) {
  if (ref.itemId) return tx.statementBatchItem.findFirst({ where: { id: ref.itemId, batchId: batch.id }, include: { statement: { select: { id: true, fileKey: true } } } });
  if (!ref.investorId) throw new AppError(422, "ITEM_REQUIRED", "Name the statement to change.");
  if (batch.series === "periodic") throw new AppError(422, "ITEM_REQUIRED", "A batch of quarterly and annual statements can hold several statements for one investor. Name the statement itself.");
  return tx.statementBatchItem.findFirst({ where: { batchId: batch.id, investorId: ref.investorId, investmentId: null }, include: { statement: { select: { id: true, fileKey: true } } } });
}

/** Removes an item and its statement inside a transaction; returns the file to delete once it commits. */
async function removeItem(tx: Tx, item: StatementBatchItem & { statement: { id: string; fileKey: string } | null }) {
  await tx.statementBatchItem.delete({ where: { id: item.id } });
  if (item.statement) await tx.statement.delete({ where: { id: item.statement.id } });
  return item.statement?.fileKey ?? null;
}

async function correctionFor(item: { supersedesStatementId: string | null; correctionReason: string | null }): Promise<CorrectionOf | undefined> {
  if (!item.supersedesStatementId || !item.correctionReason) return undefined;
  const original = await prisma.statement.findUniqueOrThrow({ where: { id: item.supersedesStatementId }, include: { batch: { select: { publishedAt: true } } } });
  return { statementId: original.id, version: original.version + 1, issuedOn: original.batch?.publishedAt ?? original.generatedAt, reason: item.correctionReason };
}

/** Makes one statement again (the details were fixed, or it failed). */
export async function regenerateItem(actor: BatchActor, batchId: string, ref: ItemRef): Promise<ItemOutcome> {
  await settleRejectedBatches();
  const removed = await prisma.$transaction(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    assertEditable(batch, "its statements cannot be regenerated");
    assertBuilt(batch, "its statements cannot be regenerated one by one");
    const item = await findItem(tx, batch, ref);
    if (!item) throw new NotFoundError("Statement");
    const fileKey = await removeItem(tx, item);
    await auditLog(tx, { actor: actor.id, action: "statement_batch_item_regenerated", entity: "statement_batch", entityId: batchId, details: { investorId: item.investorId, investmentId: item.investmentId }, ip: actor.ip ?? undefined });
    return { item, fileKey };
  });
  if (removed.fileKey) await deleteObject(removed.fileKey).catch(() => undefined);
  return generateSubjectItem(batchId, subjectOfItem(removed.item), await correctionFor(removed.item));
}

/** Throws the whole monthly or periodic batch away and builds it again. The caller queues the job. */
export async function regenerateBatch(actor: BatchActor, batchId: string): Promise<StatementBatch> {
  await settleRejectedBatches();
  const { batch, files } = await prisma.$transaction(async (tx) => {
    const current = await lockBatch(tx, batchId);
    assertEditable(current, "it cannot be regenerated");
    if (current.kind !== "monthly" && current.kind !== "periodic") throw new ConflictError("Only a monthly or weekly batch can be regenerated as a whole. Discard this one and make a new one.");
    const items = await tx.statementBatchItem.findMany({ where: { batchId }, include: { statement: { select: { id: true, fileKey: true } } } });
    await tx.statementBatchItem.deleteMany({ where: { batchId } });
    const statementIds = items.map((i) => i.statement?.id).filter((id): id is string => Boolean(id));
    if (statementIds.length > 0) await tx.statement.deleteMany({ where: { id: { in: statementIds } } });
    const updated = await tx.statementBatch.update({ where: { id: batchId }, data: { status: "building", generation: { increment: 1 }, builtAt: null, approvalRequestId: null, updatedAt: new Date() } });
    await auditLog(tx, { actor: actor.id, action: "statement_batch_regenerated", entity: "statement_batch", entityId: batchId, details: { generation: updated.generation }, ip: actor.ip ?? undefined });
    return { batch: updated, files: items.map((i) => i.statement?.fileKey).filter((k): k is string => Boolean(k)) };
  });
  for (const key of files) await deleteObject(key).catch(() => undefined);
  return batch;
}

/**
 * Leaves a statement out of the batch, with a reason (it goes in a follow-up batch once the problem is dealt with). In a monthly batch an investor is
 * named (they may have no item yet); in a periodic batch the item itself.
 */
export async function excludeItem(actor: BatchActor, batchId: string, ref: ItemRef, reason: string): Promise<void> {
  await settleRejectedBatches();
  const removed = await prisma.$transaction(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    assertEditable(batch, "a statement cannot be left out");
    assertBuilt(batch, "a statement cannot be left out yet");
    if (batch.kind === "correction") throw new ConflictError("A correction batch holds only the statements being corrected. Discard it instead.");
    const item = await findItem(tx, batch, ref);
    let subject: ItemSubject;
    if (item) subject = subjectOfItem(item);
    else if (ref.itemId) throw new NotFoundError("Statement");
    else {
      if (!(await tx.investorProfile.findUnique({ where: { id: ref.investorId! }, select: { id: true } }))) throw new NotFoundError("Investor");
      subject = { investorId: ref.investorId! };
    }
    const fileKey = item ? await removeItem(tx, item) : null;
    const now = new Date();
    await tx.statementBatchItem.create({ data: { batchId, investorId: subject.investorId, ...subjectData(subject), status: "excluded", excludedBy: actor.id, excludedReason: reason, createdAt: now, updatedAt: now } });
    await auditLog(tx, { actor: actor.id, action: "statement_batch_item_excluded", entity: "statement_batch", entityId: batchId, details: { investorId: subject.investorId, investmentId: isPeriodic(subject) ? subject.investmentId : null }, ip: actor.ip ?? undefined });
    return fileKey;
  });
  if (removed) await deleteObject(removed).catch(() => undefined);
}

/** Throws a batch away before it is approved. The month or week (or the number) can be built again. */
export async function discardBatch(actor: BatchActor, batchId: string): Promise<void> {
  await settleRejectedBatches();
  const files = await prisma.$transaction(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    assertEditable(batch, "it cannot be discarded");
    const items = await tx.statementBatchItem.findMany({ where: { batchId }, include: { statement: { select: { id: true, fileKey: true } } } });
    await tx.statementBatchItem.deleteMany({ where: { batchId } });
    const statementIds = items.map((i) => i.statement?.id).filter((id): id is string => Boolean(id));
    if (statementIds.length > 0) await tx.statement.deleteMany({ where: { id: { in: statementIds } } });
    await tx.statementBatch.update({ where: { id: batchId }, data: { status: "discarded", approvalRequestId: null, updatedAt: new Date() } });
    await auditLog(tx, { actor: actor.id, action: "statement_batch_discarded", entity: "statement_batch", entityId: batchId, details: { items: items.length }, ip: actor.ip ?? undefined });
    return items.map((i) => i.statement?.fileKey).filter((k): k is string => Boolean(k));
  });
  for (const key of files) await deleteObject(key).catch(() => undefined);
}

// ---------------------------------------------------------------- after publication: follow-up and corrections

/** A small batch for the statements a published batch left out (failed, or excluded) that nobody has issued since. Same series, same period. */
export async function createFollowUpBatch(actor: BatchActor, sourceBatchId: string): Promise<StatementBatch> {
  const source = await prisma.statementBatch.findUnique({ where: { id: sourceBatchId } });
  if (!source) throw new NotFoundError("Statement batch");
  if (source.status !== "approved") throw new ConflictError("Only a published batch can have a follow-up. Fix the problems in this one and raise it.");
  if (source.kind === "correction") throw new ConflictError("A correction batch has no follow-up. Issue the correction again in a new batch.");

  const left = await prisma.statementBatchItem.findMany({ where: { batchId: sourceBatchId, status: { in: ["failed", "excluded"] } }, orderBy: { id: "asc" } });
  const issued = await prisma.statementBatchItem.findMany({
    where: { status: "generated", investorId: { in: left.map((l) => l.investorId) }, batch: { series: source.series, periodStart: source.periodStart, kind: { in: [source.series === "periodic" ? "periodic" : "monthly", "follow_up"] }, status: { not: "discarded" } } },
    select: { investorId: true, investmentId: true, statementKind: true },
  });
  const issuedSet = new Set(issued.map(itemKey));
  const targets = left.filter((l) => !issuedSet.has(itemKey(l))).map(subjectOfItem);
  if (targets.length === 0) throw new ConflictError("Every statement this batch left out has been issued since.");
  if (targets.length > STATEMENT_FOLLOW_UP_MAX) throw new AppError(422, "TOO_MANY_FOR_FOLLOW_UP", `A follow-up batch holds at most ${STATEMENT_FOLLOW_UP_MAX} statements, and ${targets.length} were left out. Please contact the developers.`);

  const batch = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(source.series, source.periodStart)}))`;
    const open = await tx.statementBatch.findFirst({ where: { followsBatchId: sourceBatchId, status: { in: ["building", "pending_approval", "rejected"] } } });
    if (open) throw new ConflictError(`A follow-up batch (${open.reference}) for this one is already being prepared.`);
    const sequence = await nextSequence(tx, source.series, source.periodStart);
    const now = new Date();
    const created = await tx.statementBatch.create({
      data: { id: randomUUID(), reference: await uniqueBatchReference(tx, source.periodStart, sequence, source.series), kind: "follow_up", series: source.series, periodStart: source.periodStart, periodEnd: source.periodEnd, sequence, followsBatchId: sourceBatchId, status: "building", builtBy: actor.id, createdAt: now, updatedAt: now },
    });
    await auditLog(tx, { actor: actor.id, action: "statement_batch_follow_up_built", entity: "statement_batch", entityId: created.id, details: { follows: sourceBatchId, statements: targets.length }, ip: actor.ip ?? undefined });
    return created;
  });
  for (const subject of targets) await generateSubjectItem(batch.id, subject);
  await finishBatch(batch.id, actor, "job");
  return prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } });
}

export interface CorrectionInput {
  statementId: string;
  reason: string;
}

const BATCHED_KINDS = ["monthly", "quarterly", "annual"] as const;

/**
 * New versions of statements that were already published. Each names the statement it replaces and a reason (kept internally, never printed or
 * sent). The original must be the latest published version: a correction is itself corrected by a newer version, never beside it. One batch holds
 * corrections of ONE series and period: monthly statements of one month, or quarterly and annual statements first issued in one week's batches.
 */
export async function createCorrectionBatch(actor: BatchActor, corrections: CorrectionInput[]): Promise<StatementBatch> {
  if (corrections.length === 0) throw new AppError(422, "NOTHING_TO_CORRECT", "Name at least one statement to correct.");
  if (corrections.length > STATEMENT_CORRECTION_MAX) throw new AppError(422, "TOO_MANY_CORRECTIONS", `A correction batch holds at most ${STATEMENT_CORRECTION_MAX} statements.`);
  const ids = corrections.map((c) => c.statementId);
  if (new Set(ids).size !== ids.length) throw new AppError(422, "DUPLICATE_STATEMENT", "The same statement is named twice.");

  const originals = await prisma.statement.findMany({ where: { id: { in: ids } }, include: { batch: { select: { status: true, publishedAt: true, series: true, periodStart: true, periodEnd: true } }, correctedBy: { select: { id: true } } } });
  if (originals.length !== ids.length) throw new NotFoundError("Statement");
  for (const o of originals) {
    if (!(BATCHED_KINDS as readonly string[]).includes(o.kind) || o.batch?.status !== "approved") throw new ConflictError("Only a published monthly, quarterly or annual statement can be corrected.");
    if (o.correctedBy.length > 0) throw new ConflictError("A corrected statement for one of these has already been prepared or issued. Correct that newer one instead.");
  }
  const series: StatementBatchSeries = originals[0].kind === "monthly" ? "monthly" : "periodic";
  if (originals.some((o) => (o.kind === "monthly") !== (series === "monthly"))) throw new AppError(422, "MIXED_SERIES", "Monthly statements and quarterly or annual statements are corrected in separate batches.");
  if (new Set(originals.map((o) => isoDay(o.batch!.periodStart))).size > 1) {
    throw new AppError(422, series === "monthly" ? "MIXED_MONTHS" : "MIXED_WEEKS", series === "monthly" ? "Corrections in one batch must all be for the same month." : "Corrections in one batch must all be of statements first issued in the same week.");
  }
  if (series === "monthly" && new Set(originals.map((o) => o.investorId)).size !== originals.length) throw new AppError(422, "DUPLICATE_INVESTOR", "Only one statement per investor can be corrected in one batch.");
  if (series === "periodic" && new Set(originals.map((o) => `${o.investmentId}:${o.kind}`)).size !== originals.length) throw new AppError(422, "DUPLICATE_STATEMENT", "Only one statement per investment and kind can be corrected in one batch.");
  const period = { start: originals[0].batch!.periodStart, end: originals[0].batch!.periodEnd };

  const batch = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(series, period.start)}))`;
    const sequence = await nextSequence(tx, series, period.start);
    const now = new Date();
    const created = await tx.statementBatch.create({
      data: { id: randomUUID(), reference: await uniqueBatchReference(tx, period.start, sequence, series), kind: "correction", series, periodStart: period.start, periodEnd: period.end, sequence, status: "building", builtBy: actor.id, createdAt: now, updatedAt: now },
    });
    await auditLog(tx, { actor: actor.id, action: "statement_batch_correction_built", entity: "statement_batch", entityId: created.id, details: { statements: ids.length }, ip: actor.ip ?? undefined });
    return created;
  });
  for (const c of corrections) {
    const original = originals.find((o) => o.id === c.statementId)!;
    const subject: ItemSubject =
      original.kind === "monthly"
        ? { investorId: original.investorId }
        : { investorId: original.investorId, investmentId: original.investmentId!, statementKind: original.kind as PeriodicKind, periodStart: original.periodStart!, periodEnd: original.periodEnd! };
    await generateSubjectItem(batch.id, subject, { statementId: original.id, version: original.version + 1, issuedOn: original.batch!.publishedAt!, reason: c.reason });
  }
  await finishBatch(batch.id, actor, "job");
  return prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } });
}

// ---------------------------------------------------------------- publishing

async function executePublish(tx: Tx, ctx: ApprovalExecutionContext) {
  const batch = await lockBatch(tx, ctx.entityId);
  if (batch.status !== "pending_approval" || batch.approvalRequestId !== ctx.requestId) throw new ConflictError("This batch is no longer waiting for this approval. It was changed or taken back.");
  const counts = await countsOf(tx, batch.id);
  if (counts.generated === 0) throw new ConflictError("This batch has no statements to publish.");
  const now = new Date();
  await tx.statementBatch.update({ where: { id: batch.id }, data: { status: "approved", publishedAt: now, updatedAt: now } });
  await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "statement_batch_published", entity: "statement_batch", entityId: batch.id, details: { requestId: ctx.requestId, ...counts }, });
  const { enqueueStatementAnnounce } = await import("../jobs/statementBatches");
  return { notificationIds: [] as string[], afterCommit: () => enqueueStatementAnnounce(batch.id) };
}

/**
 * The notice for one investor's statements in a periodic batch: ONE, however many they were issued that week (an anniversary issues the fourth quarter
 * and the year together), naming the annual statement when there is one.
 */
function periodicNotice(batch: StatementBatch, items: { statement_id: string; statement_kind: string | null }[]): { type: NotificationEventType; statementId: string } {
  const annual = items.find((i) => i.statement_kind === "annual");
  const pick = annual ?? items[0];
  if (batch.kind === "correction") return { type: "investor.periodic_statement_corrected", statementId: pick.statement_id };
  return { type: annual ? "investor.annual_statement_ready" : "investor.quarterly_statement_ready", statementId: pick.statement_id };
}

/**
 * Tells each investor of a published batch, once: the bell and the email. Resumable and safe to run twice: an item is stamped as it is picked, in the
 * same transaction that writes its notices; in a periodic batch all of one investor's items are stamped together and they get one notice. An account
 * that has been closed is stamped and told nothing. Returns how many investors were told.
 */
export async function announceBatch(batchId: string): Promise<number> {
  const batch = await prisma.statementBatch.findUnique({ where: { id: batchId } });
  if (!batch || batch.status !== "approved") return 0;
  const monthlyType: NotificationEventType = batch.kind === "correction" ? "investor.monthly_statement_corrected" : "investor.monthly_statement_ready";
  let told = 0;
  for (;;) {
    const pending = await prisma.statementBatchItem.findMany({ where: { batchId, status: "generated", notifiedAt: null }, select: { investorId: true }, distinct: ["investorId"], take: STATEMENT_ANNOUNCE_CHUNK, orderBy: { investorId: "asc" } });
    if (pending.length === 0) break;
    const notificationIds = await prisma.$transaction(async (tx) => {
      // The app's clock, bound (never the database's): the column holds UTC, and this is the clock every Prisma write in the row uses.
      const now = new Date();
      const picked = await tx.$queryRaw<{ investor_id: string; statement_id: string; statement_kind: string | null }[]>`
        UPDATE statement_batch_items SET notified_at = ${now}, updated_at = ${now}
        WHERE batch_id = ${batchId}::uuid AND investor_id = ANY(${pending.map((p) => p.investorId)}::uuid[]) AND status = 'generated' AND notified_at IS NULL
        RETURNING investor_id, statement_id, statement_kind::text AS statement_kind`;
      const byInvestorItems = new Map<string, typeof picked>();
      for (const p of picked) byInvestorItems.set(p.investor_id, [...(byInvestorItems.get(p.investor_id) ?? []), p]);
      const investors = await tx.investorProfile.findMany({ where: { id: { in: [...byInvestorItems.keys()] } }, select: { id: true, userId: true, user: { select: { status: true } } } });
      const byInvestor = new Map(investors.map((i) => [i.id, i]));
      const ids: string[] = [];
      for (const [investorId, items] of byInvestorItems) {
        const investor = byInvestor.get(investorId);
        if (!investor || investor.user.status === "closed") continue;
        const notice = batch.series === "periodic" ? periodicNotice(batch, items) : { type: monthlyType, statementId: items[0].statement_id };
        ids.push(...(await notify(tx, { type: notice.type, userId: investor.userId, payload: { statementId: notice.statementId } })).notificationIds);
        told += 1;
      }
      return ids;
    });
    await enqueueDispatch(notificationIds);
  }
  return told;
}

/** Published batches that still have investors to tell (a job that stopped part-way): what the sweep hands back to `announce`. */
export async function findBatchesToAnnounce(): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT b.id FROM statement_batches b JOIN statement_batch_items i ON i.batch_id = b.id
    WHERE b.status = 'approved' AND i.status = 'generated' AND i.notified_at IS NULL`;
  return rows.map((r) => r.id);
}

/** Monthly and weekly batches still being filled whose job is not known to be running: what the sweep hands back to `build`. */
export async function findBatchesToBuild(): Promise<{ id: string; generation: number }[]> {
  return prisma.statementBatch.findMany({ where: { kind: { in: ["monthly", "periodic"] }, status: "building", builtAt: null }, select: { id: true, generation: true } });
}

// ---------------------------------------------------------------- the approval

type DescribedItem = StatementBatchItem & { investor: { fullName: string; investorRfid: string | null }; investment: { internalRef: string; startDate: Date | null } | null };
const itemSubjectView = (i: DescribedItem) => ({
  investorName: i.investor.fullName,
  investorRfid: i.investor.investorRfid,
  internalRef: i.investment?.internalRef ?? null,
  statementKind: i.statementKind,
  periodStart: i.periodStart ? isoDay(i.periodStart) : null,
  periodEnd: i.periodEnd ? isoDay(i.periodEnd) : null,
  ...statementWindowNumbers({ kind: i.statementKind, periodStart: i.periodStart }, i.investment?.startDate),
});

/**
 * What the approver reads. The batch's period is a month (`month`) or a week (`week` = its Monday); `periodStart`/`periodEnd` are its first and last
 * day either way. A follow-up or correction batch carries its source's period: for a periodic correction, the week the corrected statements were FIRST
 * issued in; each corrected statement's own window is on its row in `corrections`.
 */
async function describeBatch(entityId: string) {
  const batch = await prisma.statementBatch.findUnique({ where: { id: entityId }, include: { follows: { select: { reference: true } } } });
  if (!batch) return null;
  const include = { investor: { select: { fullName: true, investorRfid: true } }, investment: { select: { internalRef: true, startDate: true } } } as const;
  const items = (await prisma.statementBatchItem.findMany({ where: { batchId: entityId, status: { not: "generated" } }, include, orderBy: { id: "asc" }, take: 200 })) as DescribedItem[];
  const corrections = batch.kind === "correction" ? await prisma.statementBatchItem.findMany({ where: { batchId: entityId, status: "generated" }, include: { ...include, statement: { select: { version: true } } }, orderBy: { id: "asc" }, take: 200 }) : [];
  const counts = await countsOf(prisma, entityId);
  return {
    reference: batch.reference,
    kind: batch.kind,
    series: batch.series,
    ...periodFields(batch),
    periodStart: isoDay(batch.periodStart),
    periodEnd: isoDay(batch.periodEnd),
    followsReference: batch.follows?.reference ?? null,
    counts,
    failed: items.filter((i) => i.status === "failed").map((i) => ({ ...itemSubjectView(i), error: itemErrorMessage(i.errorCode) })),
    excluded: items.filter((i) => i.status === "excluded").map((i) => ({ ...itemSubjectView(i), reason: i.excludedReason })),
    corrections: corrections.map((c) => ({ ...itemSubjectView(c as DescribedItem), newVersion: c.statement?.version ?? null, reason: c.correctionReason })),
  };
}

async function resolveBatchSubjects(_db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  // A batch is about a month or a week, not about one investor.
  return new Map(entries.map((e) => [e.key, { ...NULL_APPROVAL_SUBJECT }]));
}

registerApprovalAction({
  entityType: "statement_batch",
  action: "publish",
  movesMoney: false,
  summary: "Publishes a batch of investor statements: each appears in the investor's documents and is emailed to them. Nothing reaches an investor before this is approved, and a published statement is never changed (a mistake is fixed by a corrected statement).",
  raiserRoles: STATEMENT_BATCH_RAISER_ROLES,
  approverRoles: [...STATEMENT_BATCH_APPROVER_ROLES],
  computeFingerprint: (tx, entityId) => batchFingerprint(tx, entityId),
  describe: (entityId) => describeBatch(entityId),
  resolveSubjects: resolveBatchSubjects,
  raiseNotificationType: "statements.batch_awaiting_approval",
  execute: executePublish,
});

// ---------------------------------------------------------------- the preview an admin opens

export async function previewItem(actor: BatchActor, batchId: string, itemId: string) {
  const item = await prisma.statementBatchItem.findFirst({ where: { id: itemId, batchId }, include: { statement: { select: { fileKey: true, version: true } }, batch: { select: { reference: true } } } });
  if (!item?.statement) throw new NotFoundError("Statement");
  const filename = `${BRAND.fileName}-statement-preview-${item.batch.reference}-${item.id.slice(0, 8)}.pdf`;
  const url = await getPresignedGetUrl(item.statement.fileKey, DOCUMENT_DOWNLOAD_EXPIRY_SECONDS, { filename, contentType: "application/pdf" });
  await auditLog(prisma, { actor: actor.id, action: "statement_previewed", entity: "statement_batch", entityId: batchId, details: { itemId, investorId: item.investorId }, ip: actor.ip ?? undefined });
  return { url, filename, expiresInSeconds: DOCUMENT_DOWNLOAD_EXPIRY_SECONDS };
}

export { previousMonth };
