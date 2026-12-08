import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { deleteObject, putObject } from "../lib/s3";
import { enqueueDispatch, notify } from "../notifications/service";
import { OPEN_LINE_STATUSES } from "../payouts/planning";
import { MATURITY_STATEMENT_TITLE, type StatementDocument } from "./pdf";
import { detailsFor, longDate, newKey, printable, render, sha256, usd, whoIs, type Who } from "./service";
import { BRAND } from "../config/brand";

/**
 * The maturity statement (Slice 5): one document for an investment that has been paid out or reinvested in full, written once and never
 * changed. It says what the investor put in, what they were paid over the life of the investment, what was deducted (ONE total, however
 * many reasons there were), and what they were paid or reinvested. Every figure is read from ledger postings, so it is the ledger's;
 * and it refuses to be written unless principal less deductions equals what was paid out plus what was reinvested, to the cent.
 * It carries nothing of the returns engine: no buffer, no advance, no split, no reason for a deduction.
 *
 * It is written when the investment is closed out AND every payout it earned has been paid, whichever happens last: the withdrawal's
 * settlement, a reinvestment's activation and a payout's settlement each ask for it once their own transaction has committed
 * (jobs/statements.ts), and a sweep behind them finds any that was missed.
 */

const ZERO = new Prisma.Decimal(0);

export type MaturityStatementOutcome = "created" | "exists" | "not_ready";

/** Why a maturity statement cannot be written yet, in words for a log; null when it can. */
export async function maturityStatementBlock(investmentId: string): Promise<string | null> {
  const investment = await prisma.investment.findUnique({ where: { id: investmentId }, select: { status: true } });
  if (!investment || investment.status !== "withdrawn") return "the investment is not closed out";
  const settlement = await prisma.maturitySettlement.findFirst({ where: { investmentId, status: "settled" }, select: { closedOutAt: true } });
  if (!settlement?.closedOutAt) return "its settlement is not closed out";
  if (await prisma.payout.count({ where: { investmentId, status: { in: [...OPEN_LINE_STATUSES] } } })) return "a payout is still on its way";
  if (await prisma.distribution.count({ where: { investmentId, status: { not: "reversed" }, payoutId: null } })) return "profit credited to it has not been paid out yet";
  return null;
}

/** The sum of the amounts of postings on one kind of account, in the transactions of the given type and source. */
async function postingsSum(args: { type: string[]; sourceType: "investment" | "payout" | "withdrawal" | "settlement"; sourceIds: string[]; investorId: string; accountType: string; direction: "debit" | "credit" }) {
  if (args.sourceIds.length === 0) return ZERO;
  const rows = await prisma.ledgerPosting.aggregate({
    where: {
      direction: args.direction,
      account: { ownerType: "investor", ownerId: args.investorId, accountType: args.accountType as never },
      transaction: { type: { in: args.type }, sourceType: args.sourceType, sourceId: { in: args.sourceIds } },
    },
    _sum: { amount: true },
  });
  return rows._sum.amount ?? ZERO;
}

export async function generateMaturityStatement(investmentId: string): Promise<MaturityStatementOutcome> {
  const existing = await prisma.statement.findFirst({ where: { investmentId, kind: "maturity" }, select: { id: true } });
  if (existing) return "exists";
  if (await maturityStatementBlock(investmentId)) return "not_ready";

  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId }, include: { package: { select: { name: true } }, investor: true } });
  const settlement = await prisma.maturitySettlement.findFirstOrThrow({ where: { investmentId, status: "settled" } });
  const investorId = investment.investorId;

  const payouts = await prisma.payout.findMany({ where: { investmentId }, select: { id: true } });
  const withdrawals = await prisma.withdrawal.findMany({ where: { investmentId }, select: { id: true } });
  const reinvestments = await prisma.investment.findMany({ where: { reinvestedFromInvestmentId: investmentId, status: { not: "cancelled" } }, select: { id: true, internalRef: true } });
  const payoutIds = payouts.map((p) => p.id);
  const withdrawalIds = withdrawals.map((w) => w.id);

  const principal = await postingsSum({ type: ["investment_activation", "reinvestment"], sourceType: "investment", sourceIds: [investmentId], investorId, accountType: "locked_principal", direction: "credit" });
  const paidProfit = (await postingsSum({ type: ["payout_paid"], sourceType: "payout", sourceIds: payoutIds, investorId, accountType: "profit_payable", direction: "debit" })).minus(
    await postingsSum({ type: ["payout_returned"], sourceType: "payout", sourceIds: payoutIds, investorId, accountType: "profit_payable", direction: "credit" }),
  );
  const settlementIds = [settlement.id];
  const deductions = (await postingsSum({ type: ["advance_recovered", "early_exit_deductions"], sourceType: "settlement", sourceIds: settlementIds, investorId, accountType: "withdrawable", direction: "debit" }));
  const paidOut = (await postingsSum({ type: ["withdrawal_paid"], sourceType: "withdrawal", sourceIds: withdrawalIds, investorId, accountType: "pending_withdrawal", direction: "debit" })).minus(
    await postingsSum({ type: ["withdrawal_returned"], sourceType: "withdrawal", sourceIds: withdrawalIds, investorId, accountType: "pending_withdrawal", direction: "credit" }),
  );
  const reinvested = await postingsSum({ type: ["reinvestment"], sourceType: "investment", sourceIds: reinvestments.map((r) => r.id), investorId, accountType: "withdrawable", direction: "debit" });

  if (!principal.minus(deductions).equals(paidOut.plus(reinvested)) || !principal.minus(deductions).equals(settlement.amountDue)) {
    throw new Error(`The maturity statement of investment ${investmentId} does not reconcile with the ledger (principal ${principal.toFixed(2)}, deductions ${deductions.toFixed(2)}, paid ${paidOut.toFixed(2)}, reinvested ${reinvested.toFixed(2)}, amount due ${settlement.amountDue.toFixed(2)}).`);
  }

  const who = await whoIs(investment.investor);
  const now = new Date();
  const endDate = investment.maturityDate!;
  const bytes = await render(
    maturityStatementDocument({
      who,
      internalRef: investment.internalRef,
      packageName: await printable(investment.package.name),
      startDate: investment.startDate!,
      endDate,
      earlyExit: settlement.kind === "early_exit",
      originalMaturityDate: investment.originalMaturityDate,
      principal,
      deductions,
      paidOut,
      reinvested,
      reinvestedInto: reinvestments.map((r) => r.internalRef),
      paidProfit,
      now,
    }),
    now,
  );

  const key = newKey();
  await putObject(key, Buffer.from(bytes), "application/pdf");
  const created = await prisma.statement.createMany({
    data: [{ investorId, kind: "maturity", periodStart: investment.startDate!, periodEnd: endDate, fileKey: key, contentHash: sha256(bytes), investmentId, generatedAt: now }],
    skipDuplicates: true,
  });
  if (created.count === 0) {
    await deleteObject(key).catch(() => undefined);
    return "exists";
  }
  const written = await prisma.statement.findFirst({ where: { investmentId, kind: "maturity" }, select: { id: true } });
  if (written) {
    try {
      const { notificationIds } = await prisma.$transaction((tx) => notify(tx, { type: "investor.statement_ready", userId: investment.investor.userId, payload: { statementId: written.id, investmentId } }));
      await enqueueDispatch(notificationIds);
    } catch (err) {
      console.error("[statements] could not write the 'statement ready' notice:", err instanceof Error ? err.name : "unknown");
    }
  }
  return "created";
}

/** The maturity statement's document, from what was read for it: no database, no clock. `packageName` is already printable. */
export function maturityStatementDocument(input: {
  who: Who;
  internalRef: string;
  packageName: string;
  startDate: Date;
  endDate: Date;
  earlyExit: boolean;
  originalMaturityDate: Date | null;
  principal: Prisma.Decimal;
  deductions: Prisma.Decimal;
  paidOut: Prisma.Decimal;
  reinvested: Prisma.Decimal;
  /** The internal references of the investments it was reinvested into. */
  reinvestedInto: string[];
  paidProfit: Prisma.Decimal;
  now: Date;
}): StatementDocument {
  const { who, principal, deductions, paidOut, reinvested, paidProfit } = input;
  return {
    title: MATURITY_STATEMENT_TITLE,
    issuedOn: longDate(input.now),
    subject: `Maturity statement for investment ${input.internalRef}`,
    intro: "This statement closes your investment. It shows the money you put in, the payouts you received, anything deducted, and where the rest went. All amounts are in USD.",
    details: [
      ...detailsFor(who, Boolean(who.contact)),
      { label: "Investment", value: input.internalRef },
      { label: "Package", value: input.packageName },
      { label: "Started", value: longDate(input.startDate) },
      // An early exit moved the maturity date to the exit date; the date the agreement named is kept and printed beside it.
      ...(input.earlyExit && input.originalMaturityDate ? [{ label: "Original maturity date", value: longDate(input.originalMaturityDate) }] : []),
      { label: input.earlyExit ? "Ended early on" : "Matured on", value: longDate(input.endDate) },
    ],
    highlight: { label: reinvested.isZero() ? "Amount paid to you" : paidOut.isZero() ? "Amount reinvested" : "Amount paid or reinvested", value: usd(paidOut.plus(reinvested)), hint: "Your principal less any deductions." },
    sections: [
      {
        kind: "details",
        heading: "Your principal",
        amounts: true,
        rows: [
          { label: "Principal invested", value: usd(principal) },
          { label: "Deductions", value: usd(deductions) },
          { label: "Amount due to you", value: usd(principal.minus(deductions)), bold: true },
        ],
      },
      {
        kind: "details",
        heading: "Where it went",
        amounts: true,
        rows: [
          { label: "Paid to your bank account", value: usd(paidOut) },
          { label: input.reinvestedInto.length > 0 ? `Reinvested (${input.reinvestedInto.join(", ")})` : "Reinvested", value: usd(reinvested) },
          { label: "Total", value: usd(paidOut.plus(reinvested)), bold: true },
        ],
      },
      {
        kind: "details",
        heading: "Payouts you received over the life of this investment",
        amounts: true,
        rows: [{ label: "Payouts paid to you", value: usd(paidProfit), bold: true }],
      },
    ],
    notes: [
      `Payouts are paid to you as they fall due and are not part of the amounts above. ${BRAND.Company} pays the bank charges for sending your money.`,
      ...(reinvested.isZero() ? [] : [`The part you reinvested moved inside ${BRAND.company} into your new investment under a new agreement; no cash was sent to you for it.`]),
    ],
    supportEmail: env.SUPPORT_EMAIL,
  };
}

/** Closed-out investments with no maturity statement, oldest first: what the sweep hands back to the job. */
export async function findMaturityStatementsMissing(limit = 200): Promise<{ id: string }[]> {
  return prisma.investment.findMany({
    where: { status: "withdrawn", settlements: { some: { status: "settled", closedOutAt: { not: null } } }, statements: { none: { kind: "maturity" } } },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
}
