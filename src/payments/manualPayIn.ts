import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { AppError, BadRequestError, ConflictError, NotFoundError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { PAYMENTS_ADMIN_ROLES, PLATFORM_CURRENCY, REFUND_IN_PROGRESS_STATUSES, SYSTEM_ACTOR_ID } from "../config/constants";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { NULL_APPROVAL_SUBJECT, registerApprovalAction, type ApprovalDb, type ApprovalExecutionContext, type ApprovalExecutionResult, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { enqueueDispatch } from "../notifications/service";
import { ACTIVATION_APPROVER_ROLES, applyShortfallTopUpInTx, recordFundsReceivedInTx } from "../investments/activation";
import { ensurePendingFunding } from "../investments/service";
import { adminEventActor, SYSTEM_EVENT_ACTOR } from "../investments/events";
import { lockInvestment } from "./detach";
import { BRAND } from "../config/brand";

/**
 * Money that reached the company OUTSIDE Airwallex (another bank account), recorded by staff: "Record payment received (manual)" on an investment.
 * `investment:record_manual_payment`, raised by the payments roles and confirmed by a different admin (the super admin alone, with the step-up
 * code and the alert, as for every action that moves money). Confirming does what a webhook deposit does, by calling the same code: the
 * funds-received posting (or the top-up of a shortfall investment) with its shortfall and overpayment rules, then the activation approval.
 *
 * What it adds to a webhook deposit: the payment row is on the MANUAL channel with what staff entered (date received, receiving account, an
 * optional bank reference, an internal note), a `resolved` reconciliation so every deposit has one, and the maker and checker on the ledger.
 *
 * DOUBLE-COUNTING with Airwallex: the money is booked once, here. A later Airwallex webhook for the same investment finds it already funded and
 * is held in suspense for a person (payments/service.ts classifyAndMatch); the one case that would otherwise be applied on its own, a top-up of
 * a shortfall investment, is why a record is REFUSED while the investment has an open Airwallex reconciliation, at the raise and again under
 * the lock when it is confirmed. A deposit of the same amount that is held in suspense only WARNS: the person is told, and decides.
 *
 * No ledger account stands for the other bank: the ledger holds what the company owes, not where the cash sits (an Airwallex deposit is booked the
 * same way), so the receiving account is a fact on the payment row, not an account.
 */

export const MANUAL_PAYMENT_ACTION = "record_manual_payment";
export const RECORDABLE_STATUSES = ["docs_signed", "pending_funding", "funding_shortfall"] as const;
const SAME_AMOUNT_LOOKBACK_DAYS = 45;

type Tx = Prisma.TransactionClient;
type Meta = { ip?: string | null; userAgent?: string | null };

export interface ManualPaymentBody {
  amount: string;
  receivedOn: string;
  receivingAccount: string;
  bankReference?: string | null;
  note?: string | null;
}

interface ManualPaymentPayload {
  amount: string;
  receivedOn: string;
  receivingAccount: string;
  bankReference: string | null;
  note: string | null;
  warnings: string[];
}

const dayOf = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
const todayUtc = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");

function isPayload(p: unknown): p is ManualPaymentPayload {
  const o = p as Partial<ManualPaymentPayload> | null;
  return !!o && typeof o.amount === "string" && typeof o.receivedOn === "string" && typeof o.receivingAccount === "string";
}

export interface ManualPaymentIssue {
  code: string;
  message: string;
}

/** A bank account as a label a person can pick: bank, holder and the last four characters. Never a whole number. */
function accountLabel(details: { bankName?: unknown; accountName?: unknown; accountNumber?: unknown; iban?: unknown } | null): string | null {
  if (!details || typeof details.bankName !== "string" || typeof details.accountName !== "string") return null;
  const number = typeof details.iban === "string" && details.iban ? details.iban : typeof details.accountNumber === "string" ? details.accountNumber : "";
  const last4 = number.replace(/\s+/g, "").slice(-4);
  return `${details.bankName} - ${details.accountName}${last4 ? ` (ending ${last4})` : ""}`;
}

/** What stops a record, and what only deserves a look, for this investment and (when given) this amount. Read inside `db`, so a confirm re-asks under its lock. */
async function assess(db: Tx | typeof prisma, investmentId: string, amount: Prisma.Decimal | null) {
  const investment = await db.investment.findUnique({ where: { id: investmentId }, include: { package: { select: { bankDetails: true } } } });
  if (!investment) throw new NotFoundError("Investment");
  const blockers: ManualPaymentIssue[] = [];
  const warnings: ManualPaymentIssue[] = [];

  if (!(RECORDABLE_STATUSES as readonly string[]).includes(investment.status) || investment.reinvestedFromInvestmentId) {
    blockers.push({ code: "INVESTMENT_NOT_AWAITING_PAYMENT", message: "This investment is not waiting for a payment, so no payment can be recorded for it." });
  }
  const openAirwallex = await db.reconciliation.count({ where: { investmentId, status: { in: ["exception", "mismatched"] } } });
  if (openAirwallex > 0) {
    blockers.push({
      code: "OPEN_AIRWALLEX_RECONCILIATION",
      message: "A deposit that arrived through the bank network is waiting to be matched to this investment. Match that deposit instead; recording a second payment could count the same money twice.",
    });
  }
  const pending = await db.approvalRequest.count({ where: { entityType: "investment", entityId: investmentId, action: MANUAL_PAYMENT_ACTION, status: "pending" } });
  if (pending > 0) blockers.push({ code: "MANUAL_PAYMENT_PENDING", message: "A manual payment for this investment is already waiting for a second administrator's decision." });
  if (investment.status === "funding_shortfall") {
    const refund = await db.refund.count({ where: { investmentId, source: "investment", status: { in: REFUND_IN_PROGRESS_STATUSES } } });
    if (refund > 0) blockers.push({ code: "REFUND_IN_PROGRESS", message: "A refund of this investment's whole payment is in progress, so nothing can be added to it." });
  }
  if (amount) {
    const since = new Date(Date.now() - SAME_AMOUNT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
    const same = await db.reconciliation.count({
      where: { status: { in: ["exception", "mismatched"] }, paymentTransaction: { is: { amount, direction: "inbound", createdAt: { gte: since } } } },
    });
    if (same > 0) {
      warnings.push({
        code: "AIRWALLEX_DEPOSIT_SAME_AMOUNT",
        message: "A deposit of the same amount that arrived through the bank network is waiting to be matched. If it is this payment, match that deposit instead of recording it here.",
      });
    }
  }

  const accounts: { key: string; label: string }[] = [];
  const frozen = accountLabel(investment.fundingBankDetails as { bankName?: unknown; accountName?: unknown; accountNumber?: unknown; iban?: unknown } | null);
  if (frozen) accounts.push({ key: "shown_to_investor", label: frozen });
  const pkg = accountLabel(investment.package.bankDetails);
  if (pkg && pkg !== frozen) accounts.push({ key: "package", label: pkg });
  return { investment, blockers, warnings, accounts };
}

/** GET /admin/investments/:id/manual-payment/options */
export async function getManualPaymentOptions(investmentId: string, amount: string | null) {
  const parsed = amount && /^\d+(\.\d{1,2})?$/.test(amount) ? new Prisma.Decimal(amount) : null;
  const a = await assess(prisma, investmentId, parsed);
  return { receivingAccounts: a.accounts, blockers: a.blockers, warnings: a.warnings, canRaise: a.blockers.length === 0 };
}

export async function raiseManualPayment(admin: { id: string; roles: string[] }, investmentId: string, body: ManualPaymentBody, meta: Meta = {}) {
  const amount = new Prisma.Decimal(body.amount);
  if (!amount.isFinite() || amount.lte(0) || amount.decimalPlaces() > 2) throw new BadRequestError("The amount must be more than zero, with at most two decimal places.");
  if (dayOf(body.receivedOn).getTime() > todayUtc().getTime()) throw new ConflictError("The date the money was received cannot be in the future.");

  const { dto, notificationIds, afterCommit, warnings } = await prisma.$transaction(
    async (tx) => {
      // The same lock order as every deposit path: the investment last, and its pending activation request before it (lockInvestment).
      await lockInvestment(tx, investmentId);
      const a = await assess(tx, investmentId, amount);
      if (a.blockers.length > 0) throw new AppError(409, a.blockers[0].code, a.blockers[0].message, { blockers: a.blockers });
      const payload: ManualPaymentPayload = {
        amount: amount.toFixed(2),
        receivedOn: body.receivedOn,
        receivingAccount: body.receivingAccount.trim(),
        bankReference: body.bankReference?.trim() || null,
        note: body.note?.trim() || null,
        warnings: a.warnings.map((w) => w.code),
      };
      await auditLog(tx, {
        actor: admin.id,
        action: "manual_payment_raised",
        entity: "investment",
        entityId: investmentId,
        details: { amount: payload.amount, receivedOn: payload.receivedOn, warnings: payload.warnings },
        ip: meta.ip ?? undefined,
      });
      const raised = await raiseApprovalRequestInTx(
        tx,
        admin.id,
        admin.roles,
        {
          entityType: "investment",
          action: MANUAL_PAYMENT_ACTION,
          entityId: investmentId,
          payload,
          requestedAmount: payload.amount,
          remarks: `Record a payment of ${PLATFORM_CURRENCY} ${payload.amount} received outside the bank network for investment ${a.investment.internalRef}.`,
        },
        meta,
      );
      return { ...raised, warnings: a.warnings };
    },
    { timeout: 60_000, maxWait: 10_000 },
  );
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { approvalRequest: dto, warnings };
}

// ---------------------------------------------------------------- confirming

async function confirmManualPayment(tx: Tx, ctx: ApprovalExecutionContext): Promise<ApprovalExecutionResult> {
  if (!isPayload(ctx.payload)) throw new ConflictError("This request is missing what was recorded.");
  const payload = ctx.payload;
  const investmentId = ctx.entityId;
  const amount = new Prisma.Decimal(payload.amount);

  await lockInvestment(tx, investmentId);
  const a = await assess(tx, investmentId, null);
  // This request itself is the pending one; every other blocker is real now, under the lock.
  const blockers = a.blockers.filter((b) => b.code !== "MANUAL_PAYMENT_PENDING");
  if (blockers.length > 0) throw new AppError(409, blockers[0].code, blockers[0].message, { blockers });
  const investment = a.investment;

  const request = await tx.approvalRequest.findUnique({ where: { id: ctx.requestId }, select: { maker: true } });
  const actors = await approvalLedgerActors(tx, ctx.requestId);
  const recordedBy = request?.maker ?? SYSTEM_ACTOR_ID;
  const confirmedBy = actors.checker ?? recordedBy;
  const decider = actors.checker ? adminEventActor(actors.checker) : SYSTEM_EVENT_ACTOR;

  const now = new Date();
  const payment = await tx.paymentTransaction.create({
    data: {
      id: randomUUID(),
      direction: "inbound",
      method: "wire_swift",
      channel: "manual",
      internalRef: investment.internalRef,
      amount,
      currency: PLATFORM_CURRENCY,
      status: "completed",
      payerReference: payload.bankReference ?? undefined,
      settlesType: "investment",
      settlesId: investment.id,
      receivedOn: dayOf(payload.receivedOn),
      receivingAccount: payload.receivingAccount,
      bankReference: payload.bankReference,
      manualNote: payload.note,
      manualRequestId: ctx.requestId,
      manualRecordedBy: recordedBy,
      createdAt: now,
    },
  });
  await tx.reconciliation.create({
    data: {
      id: randomUUID(),
      paymentTransactionId: payment.id,
      status: "resolved",
      investmentId: investment.id,
      resolvedBy: confirmedBy,
      reconciledAt: now,
      notes: `Recorded by hand: the money reached ${BRAND.company} outside the bank network and was confirmed by a second administrator.`,
    },
  });
  await auditLog(tx, {
    actor: confirmedBy,
    action: "manual_payment_confirmed",
    entity: "investment",
    entityId: investment.id,
    details: { paymentTransactionId: payment.id, approvalRequestId: ctx.requestId, recordedBy, amount: amount.toFixed(2), receivedOn: payload.receivedOn },
  });

  const meta = { ip: null, userAgent: `manual-payment:${ctx.requestId}` };
  if (investment.status === "funding_shortfall") {
    const topUp = await applyShortfallTopUpInTx(tx, SYSTEM_ACTOR_ID, ["system"], investment.id, amount.toFixed(2), payment.id, meta, decider, actors);
    return { notificationIds: topUp.notificationIds };
  }
  if (investment.status === "docs_signed") await ensurePendingFunding(investment.id, tx, decider, { via: "manual_payment" });
  const fresh = await tx.investment.findUniqueOrThrow({ where: { id: investment.id } });
  if (fresh.status !== "pending_funding") throw new ConflictError(`Investment ${investment.internalRef} isn't waiting for its first payment any more, so this payment could not be applied to it.`);
  const funded = await recordFundsReceivedInTx(tx, SYSTEM_ACTOR_ID, ["system"], investment.id, amount.toFixed(2), meta, payment.id, decider, actors);
  return { notificationIds: funded.notificationIds };
}

async function resolveSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const investments = await db.investment.findMany({
    where: { id: { in: [...new Set(entries.map((e) => e.entityId))] } },
    include: { investor: { select: { fullName: true, investorRfid: true, user: { select: { email: true } } } }, package: { select: { name: true } } },
  });
  const byId = new Map(investments.map((i) => [i.id, i]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const investment = byId.get(entry.entityId);
    if (!investment) continue;
    out.set(entry.key, {
      ...NULL_APPROVAL_SUBJECT,
      investorId: investment.investorId,
      investorName: investment.investor.fullName,
      investorEmail: investment.investor.user.email,
      investorRfid: investment.investor.investorRfid,
      investmentId: investment.id,
      internalRef: investment.internalRef,
      packageName: investment.package.name,
      amount: isPayload(entry.payload) ? entry.payload.amount : null,
      currency: PLATFORM_CURRENCY,
    });
  }
  return out;
}

registerApprovalAction({
  entityType: "investment",
  action: MANUAL_PAYMENT_ACTION,
  movesMoney: true,
  summary:
    `Records that an investor's payment reached ${BRAND.company} outside the bank network. Once confirmed it is booked exactly like a deposit that arrived through the bank network: the investment is marked funded, or topped up if it was short, and goes on to its activation approval.`,
  raiserRoles: PAYMENTS_ADMIN_ROLES,
  approverRoles: ACTIVATION_APPROVER_ROLES,
  computeFingerprint: async (tx, entityId) => {
    const investment = await tx.investment.findUnique({ where: { id: entityId }, select: { status: true, amountReceived: true } });
    return investment ? `${investment.status}:${investment.amountReceived?.toFixed(2) ?? "-"}` : "missing";
  },
  describe: async (entityId, payload) => {
    if (!isPayload(payload)) return null;
    const investment = await prisma.investment.findUnique({ where: { id: entityId }, select: { internalRef: true, principal: true } });
    return {
      investmentRef: investment?.internalRef ?? null,
      committedPrincipal: investment?.principal.toFixed(2) ?? null,
      amount: payload.amount,
      currency: PLATFORM_CURRENCY,
      receivedOn: payload.receivedOn,
      receivingAccount: payload.receivingAccount,
      bankReference: payload.bankReference,
      note: payload.note,
      warnings: payload.warnings,
    };
  },
  resolveSubjects,
  execute: confirmManualPayment,
  // Raising changes nothing but the request, so withdrawing it needs nothing undone.
  onWithdrawn: async () => {},
});
