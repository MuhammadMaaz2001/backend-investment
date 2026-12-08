import { Prisma } from "../generated/prisma/client";
import { SHORT_DEPOSIT_ABSORB_LIMIT_USD } from "../config/constants";

/**
 * The one place the gap between what was committed and what has arrived is worked out, and where it
 * is judged against the limit the company covers automatically. `evaluateFundingAndAdvance`, the first
 * deposit's evaluation (both in activation.ts) and the admin detail's `fundingShortfall` all read it,
 * so what an admin is shown can never drift from what the system will actually do.
 */
export function evaluateFundingGap(committedPrincipal: Prisma.Decimal, amountReceived: Prisma.Decimal) {
  // Positive = short, zero/negative = an exact match or an overpayment.
  const shortfall = committedPrincipal.minus(amountReceived);
  const isBlockingShortfall = shortfall.gt(SHORT_DEPOSIT_ABSORB_LIMIT_USD);
  const isAbsorbedShortfall = shortfall.gt(0) && !isBlockingShortfall;
  return { shortfall, isBlockingShortfall, isAbsorbedShortfall };
}

/** What an admin needs to chase a `funding_shortfall` investment: the gap still open, the limit, and
 * the smallest further payment after which the investment can move on (never negative). */
export function fundingShortfallView(committedPrincipal: Prisma.Decimal, amountReceived: Prisma.Decimal) {
  const { shortfall } = evaluateFundingGap(committedPrincipal, amountReceived);
  const absorbLimit = new Prisma.Decimal(SHORT_DEPOSIT_ABSORB_LIMIT_USD);
  return {
    remainingGap: shortfall.toFixed(2),
    absorbLimit: absorbLimit.toFixed(2),
    minimumTopUpToProceed: Prisma.Decimal.max(0, shortfall.minus(absorbLimit)).toFixed(2),
  };
}

export type FundingDifferenceKind = "short" | "exact" | "over";

/** What an approver is shown about the money behind an activation: the signed difference (received
 * minus the agreed amount: negative when short, positive when over), which of the three it is, and
 * whether a short deposit is within the limit the company absorbs as bank charges. Derived from
 * `evaluateFundingGap` — the same judgement activation makes — so a screen needs no arithmetic. */
export function fundingDifferenceView(committedPrincipal: Prisma.Decimal, amountReceived: Prisma.Decimal) {
  const { shortfall, isAbsorbedShortfall } = evaluateFundingGap(committedPrincipal, amountReceived);
  const kind: FundingDifferenceKind = shortfall.gt(0) ? "short" : shortfall.lt(0) ? "over" : "exact";
  return { difference: new Prisma.Decimal(0).minus(shortfall).toFixed(2), kind, absorbed: isAbsorbedShortfall };
}
