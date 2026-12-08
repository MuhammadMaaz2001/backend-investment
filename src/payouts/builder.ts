import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { Payout, PayoutBatch, PayoutHoldReason } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { SYSTEM_ACTOR_ID } from "../config/constants";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { startOfUtcDay } from "./cadence";
import { AUTO_CLEARING_HOLD_REASONS, INVESTOR_NOTIFIED_HOLD_REASONS, evaluateLineHold } from "./holds";
import { BUILDABLE_LINE_STATUSES, OPEN_LINE_STATUSES, planInvestments } from "./planning";
import { getPayoutSettings } from "./settings";
import { settleRejectedBatches } from "./batchSettle";

/**
 * Builds payout lines into the one open DRAFT batch. Run by the daily job and by an admin's "build now"; both call
 * `buildPayoutBatch`, which has no way to move the date other than the optional `today` that only the dev script
 * and the tests pass (no API parameter reaches it).
 *
 * For every investment that is active or matured, has a payout frequency and no line already in play beyond
 * `scheduled`/`held`, it plans the next payout (cadence.ts) and, when there is one, builds ONE line for it
 * covering every covered cadence end, or, when the investment is waiting for a profit period, below the minimum
 * (the amount rolls over: nothing is built), or not yet due, builds nothing. Each investment is its own
 * transaction: locks, in this order, the package's published profit periods (shared; a reversal takes them
 * exclusively, then the investments), then the investment, then the draft batch row. A line's distributions are
 * linked to it in the same transaction, so nothing can be paid twice and a period carrying a link cannot be reversed.
 *
 * A line that cannot be sent is built anyway, HELD with the reason (holds.ts), so everyone can see it. A held line
 * whose reason the system works out for itself is looked at again on every build; once the reason is gone it
 * rejoins the current draft (with any newer credits added). One a person put on, or the bank's return, stays
 * until released.
 */

export interface BuildResult {
  batchId: string | null;
  batchReference: string | null;
  linesCreated: number;
  linesUpdated: number;
  newlyHeld: number;
  belowMinimum: number;
  waitingForPeriod: number;
}

type Tx = Prisma.TransactionClient;

async function getOrCreateDraft(tx: Tx, input: { asOf: Date; minimum: Prisma.Decimal; source: "scheduled" | "manual"; actorId: string | null }): Promise<PayoutBatch> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"payout_batch_draft"}))`;
  const existing = await tx.payoutBatch.findFirst({ where: { status: "draft" } });
  const now = new Date();
  if (existing) {
    // The latest run's figures: the day it was built for, and the minimum in force now.
    return tx.payoutBatch.update({ where: { id: existing.id }, data: { asOfDate: input.asOf, minimumPayout: input.minimum, updatedAt: now } });
  }
  const stamp = input.asOf.toISOString().slice(0, 10).replace(/-/g, "");
  const sameDay = await tx.payoutBatch.count({ where: { reference: { startsWith: `PB-${stamp}-` } } });
  return tx.payoutBatch.create({
    data: {
      id: randomUUID(),
      reference: `PB-${stamp}-${String(sameDay + 1).padStart(2, "0")}`,
      status: "draft",
      asOfDate: input.asOf,
      minimumPayout: input.minimum,
      buildSource: input.source,
      builtBy: input.actorId,
      createdAt: now,
      updatedAt: now,
    },
  });
}

interface LineOutcome {
  kind: "created" | "updated" | "skipped_below_minimum" | "waiting" | "unchanged";
  newlyHeld: boolean;
  notificationIds: string[];
}

async function processInvestment(
  investmentId: string,
  ctx: { today: Date; minimum: Prisma.Decimal; source: "scheduled" | "manual"; actorId: string | null },
): Promise<LineOutcome> {
  const unchanged: LineOutcome = { kind: "unchanged", newlyHeld: false, notificationIds: [] };
  return prisma.$transaction(async (tx) => {
    const pkg = await tx.investment.findUnique({ where: { id: investmentId }, select: { packageId: true } });
    if (!pkg) return unchanged;
    // Same order as a period reversal: the package's published periods first (shared), then the investment.
    await tx.$queryRaw`SELECT id FROM profit_periods WHERE package_id = ${pkg.packageId}::uuid AND status = 'published' ORDER BY id FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;

    const investment = await tx.investment.findUniqueOrThrow({ where: { id: investmentId } });
    const open = await tx.payout.findFirst({ where: { investmentId, status: { in: [...OPEN_LINE_STATUSES] } } });
    if (open && !(BUILDABLE_LINE_STATUSES as readonly string[]).includes(open.status)) return unchanged;
    // A hold a person placed, or the bank's return, stays until it is released.
    if (open?.status === "held" && !AUTO_CLEARING_HOLD_REASONS.includes(open.heldReason as PayoutHoldReason)) return unchanged;

    // A line in a batch that is waiting for its decision stays exactly as the approver was shown it.
    if (open?.batchId) {
      const home = await tx.payoutBatch.findUnique({ where: { id: open.batchId }, select: { status: true } });
      if (home?.status === "pending_approval") return unchanged;
    }

    const state = (await planInvestments(tx, [investment], ctx.today, open ? new Map([[investmentId, open.id]]) : new Map())).get(investmentId)!;
    if (state.plan.kind === "waiting_for_period") return { ...unchanged, kind: "waiting" };
    if (state.plan.kind !== "line") return unchanged;
    const plan = state.plan;

    if (!open && !plan.isFinal && state.gross.lt(ctx.minimum)) return { ...unchanged, kind: "skipped_below_minimum" };
    if (state.eligible.length === 0) return unchanged;

    const verdict = await evaluateLineHold(tx, { investmentId, grossAmount: state.gross, capTotal: state.capTotal });
    const now = new Date();

    // A held line that is still held for the same kind of reason is left alone (it already sits in its batch).
    if (open?.status === "held" && verdict.reason) {
      if (verdict.reason !== open.heldReason) await tx.payout.update({ where: { id: open.id }, data: { heldReason: verdict.reason, updatedAt: now } });
      return unchanged;
    }

    const batch = await getOrCreateDraft(tx, { asOf: ctx.today, minimum: ctx.minimum, source: ctx.source, actorId: ctx.actorId });
    const status = verdict.reason ? "held" : "scheduled";
    const approvedDestination = verdict.destination ? (verdict.destination as unknown as Prisma.InputJsonValue) : Prisma.JsonNull;
    const fields = {
      batchId: batch.id,
      status,
      cadenceEnd: plan.cadenceEnd,
      isFinal: plan.isFinal,
      coveredFrom: plan.coveredFrom,
      coveredThrough: plan.coveredThrough,
      grossAmount: state.gross,
      taxWithheld: new Prisma.Decimal(0),
      netAmount: state.gross,
      heldReason: verdict.reason,
      heldNote: null,
      heldBy: verdict.reason ? SYSTEM_ACTOR_ID : null,
      heldAt: verdict.reason ? now : null,
      approvedDestination,
      updatedAt: now,
    } as const;

    let line: Payout;
    let kind: "created" | "updated";
    if (open) {
      line = await tx.payout.update({ where: { id: open.id }, data: fields });
      kind = "updated";
    } else {
      line = await tx.payout.create({ data: { id: randomUUID(), investmentId, createdAt: now, ...fields } });
      kind = "created";
    }

    // Link the credits it pays: only ones nobody has linked (the unique open-line index and this guard together mean
    // a credit can be on one line only).
    const toLink = state.eligible.map((d) => d.id);
    const linked = await tx.distribution.updateMany({ where: { id: { in: toLink }, OR: [{ payoutId: null }, { payoutId: line.id }] }, data: { payoutId: line.id } });
    if (linked.count !== toLink.length) throw new Error(`Payout line ${line.id} could not take all of its credits: another line already holds some of them.`);

    await auditLog(tx, {
      actor: ctx.actorId ?? SYSTEM_ACTOR_ID,
      action: verdict.reason ? "payout_line_held" : "payout_line_built",
      entity: "payout",
      entityId: line.id,
      details: { batchId: batch.id, investmentId, cadenceEnd: plan.cadenceEnd.toISOString().slice(0, 10), isFinal: plan.isFinal, gross: state.gross.toFixed(2), heldReason: verdict.reason, distributions: toLink.length },
    });

    // The investor is told once, when a line first becomes held for something they can put right.
    const becameHeld = Boolean(verdict.reason) && open?.status !== "held";
    const notificationIds: string[] = [];
    if (becameHeld && INVESTOR_NOTIFIED_HOLD_REASONS.includes(verdict.reason!)) {
      const investor = await tx.investorProfile.findUniqueOrThrow({ where: { id: investment.investorId }, select: { userId: true } });
      notificationIds.push(...(await notify(tx, { type: "investor.payout_held", userId: investor.userId, payload: { investmentId } })).notificationIds);
    }
    return { kind, newlyHeld: becameHeld, notificationIds };
  });
}

export async function buildPayoutBatch(opts: { source: "scheduled" | "manual"; actorId?: string | null; today?: Date } = { source: "scheduled" }): Promise<BuildResult> {
  await settleRejectedBatches();
  const today = startOfUtcDay(opts.today ?? new Date());
  const settings = await getPayoutSettings();
  const ctx = { today, minimum: settings.minimumPayout, source: opts.source, actorId: opts.actorId ?? null };

  const candidates = await prisma.investment.findMany({
    where: {
      status: { in: ["active", "matured"] },
      payoutFrequency: { not: null },
      startDate: { not: null },
      maturityDate: { not: null },
      payouts: { none: { status: { in: ["pending_approval", "approved", "sent", "failed"] } } },
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });

  const result: BuildResult = { batchId: null, batchReference: null, linesCreated: 0, linesUpdated: 0, newlyHeld: 0, belowMinimum: 0, waitingForPeriod: 0 };
  const notificationIds: string[] = [];
  for (const c of candidates) {
    const outcome = await processInvestment(c.id, ctx);
    if (outcome.kind === "created") result.linesCreated += 1;
    else if (outcome.kind === "updated") result.linesUpdated += 1;
    else if (outcome.kind === "skipped_below_minimum") result.belowMinimum += 1;
    else if (outcome.kind === "waiting") result.waitingForPeriod += 1;
    if (outcome.newlyHeld) result.newlyHeld += 1;
    notificationIds.push(...outcome.notificationIds);
  }

  const draft = await prisma.payoutBatch.findFirst({ where: { status: "draft" } });
  result.batchId = draft?.id ?? null;
  result.batchReference = draft?.reference ?? null;

  if (result.newlyHeld > 0) {
    notificationIds.push(
      ...(await prisma.$transaction(async (tx) => {
        const recipients = await getPaymentsAdminRecipientUserIds(tx);
        return (await notifyMany(tx, { type: "payments.payouts_held", userIds: recipients })).notificationIds;
      })),
    );
  }
  await enqueueDispatch(notificationIds);
  return result;
}
