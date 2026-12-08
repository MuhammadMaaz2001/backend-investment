import { z } from "zod";
import { Prisma } from "../generated/prisma/client";
import { maturityKindOf } from "./kind";

/**
 * What became of the money of an investment that reached its signed maturity date: all of it paid to the investor's bank (`withdrawn`), all of it put into a new
 * investment (`reinvested`), or some of each (`partial`). Null while it is still running, while any of the amount due is still to be dealt with, for an
 * investment that was exited early (`maturityKind` says that), and for one that never settled.
 *
 * It is worked out from the same two facts the close-out uses - withdrawals PAID against the settlement and reinvestments ACTIVATED (their request completed) -
 * and is only given once together they make up the whole amount due. So it follows the money: a paid withdrawal the bank sends back takes it away again.
 * The investor's own rows only; nothing here names an amount.
 */
export type MaturityOutcome = "withdrawn" | "reinvested" | "partial";

export const maturityOutcomeSchema = z.enum(["withdrawn", "reinvested", "partial"]).meta({
  description:
    "What became of the money of an investment that reached its maturity date, once all of it has been dealt with: withdrawn = all paid to your bank, reinvested = all put into a new investment, partial = some of each. Null while it is running or still being settled, and for an early exit (see maturityKind).",
});

/** What an investment row must carry for its outcome to be worked out (MATURITY_OUTCOME_INCLUDE). */
export const MATURITY_OUTCOME_INCLUDE = {
  settlements: { where: { status: "settled" }, select: { amountDue: true, withdrawals: { where: { status: "paid" }, select: { amount: true } } }, take: 1 },
  maturityRequests: { where: { status: "completed", planAmount: { not: null } }, select: { planAmount: true } },
} satisfies Prisma.InvestmentInclude;

export interface OutcomeRow {
  status: string;
  originalMaturityDate: Date | null;
  settlements: { amountDue: Prisma.Decimal; withdrawals: { amount: Prisma.Decimal }[] }[];
  maturityRequests: { planAmount: Prisma.Decimal | null }[];
}

const ZERO = new Prisma.Decimal(0);

export function maturityOutcomeOf(row: OutcomeRow): MaturityOutcome | null {
  if (maturityKindOf(row) !== "maturity") return null;
  const settlement = row.settlements[0];
  if (!settlement || settlement.amountDue.lte(0)) return null;
  const paid = settlement.withdrawals.reduce((t, w) => t.plus(w.amount), ZERO);
  const reinvested = row.maturityRequests.reduce((t, r) => t.plus(r.planAmount ?? ZERO), ZERO);
  if (!paid.plus(reinvested).equals(settlement.amountDue)) return null;
  if (paid.gt(0) && reinvested.gt(0)) return "partial";
  return reinvested.gt(0) ? "reinvested" : "withdrawn";
}
