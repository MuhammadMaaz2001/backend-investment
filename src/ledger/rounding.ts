import { Prisma } from "../generated/prisma/client";

const { Decimal } = Prisma;
type Decimal = Prisma.Decimal;

// How far a set of weights is allowed to drift from summing to exactly 1 before this helper
// refuses to run — deliberately wider than packages/schema.ts's own 0.001 tolerance on
// package_allocations.weight (the real-world source of "weights" this will be called with once
// activation exists), so a legitimate, already-validated allocation set is never rejected here
// a second time. Anything beyond this is treated as a genuine caller bug (e.g. forgetting a
// category), not a rounding artifact — failing loudly beats silently renormalizing bad data.
const WEIGHT_SUM_TOLERANCE = new Decimal("0.01");

export interface WeightedAllocationInput<T = string> {
  key: T;
  weight: Decimal | string | number;
}

export interface RoundedAllocation<T = string> {
  key: T;
  amount: Decimal;
}

/**
 * Splits `amount` across `allocations` proportionally by weight, with every share rounded to
 * whole cents (2dp — the precision ledger_postings.amount/ledger_accounts.balance are stored
 * at). Rounding each share independently can leave the rounded shares summing to a cent or two
 * more or less than `amount` (e.g. three equal thirds of $100.00 round to $33.33 each, totaling
 * $99.99 — one cent short of $100.00). The leftover is added to (or, if the roundings landed
 * high, subtracted from) whichever allocation has the LARGEST rounded share, so the returned
 * shares always sum to EXACTLY `amount` — never a cent off in either direction.
 *
 * This is the rule MoneyFlow §3 / Slice3 plan 6.9 specifies for activation's category split.
 * Built here as its own reusable, independently-tested primitive rather than inline in
 * activation's code, since nothing about the algorithm is specific to "categories" — any future
 * weighted money split can reuse it unchanged.
 *
 * Shares are computed against the ACTUAL sum of the given weights (not assumed to be exactly
 * 1), so real package_allocations rows — already validated elsewhere to sum to 1 within a 0.001
 * tolerance, not necessarily bit-for-bit 1.0000 — split correctly without this function needing
 * to re-enforce that exact tolerance itself. A weight sum further off than WEIGHT_SUM_TOLERANCE
 * throws, since that's a sign of a genuinely wrong call (e.g. a missing allocation), not
 * something rounding should paper over.
 */
export function splitAmountByWeight<T = string>(
  amount: Decimal | string | number,
  allocations: WeightedAllocationInput<T>[],
): RoundedAllocation<T>[] {
  if (allocations.length === 0) {
    throw new Error("splitAmountByWeight: at least one allocation is required");
  }

  const total = new Decimal(amount);
  if (!total.isFinite() || total.isNegative()) {
    throw new Error("splitAmountByWeight: amount must be a non-negative, finite value");
  }
  if (total.decimalPlaces() > 2) {
    throw new Error("splitAmountByWeight: amount must already be rounded to at most 2 decimal places");
  }

  const weights = allocations.map((a) => new Decimal(a.weight));
  for (const w of weights) {
    if (!w.isFinite() || w.lte(0)) {
      throw new Error("splitAmountByWeight: every weight must be a positive, finite value");
    }
  }

  const weightSum = weights.reduce((sum, w) => sum.plus(w), new Decimal(0));
  if (weightSum.minus(1).abs().gt(WEIGHT_SUM_TOLERANCE)) {
    throw new Error(`splitAmountByWeight: weights must sum to ~1 (got ${weightSum.toString()})`);
  }

  // Round every share to cents first — this is where the "may not sum exactly" gap appears.
  // Normalizing by the ACTUAL weight sum (not assuming it's exactly 1) keeps this correct even
  // when weightSum is only within tolerance, not bit-for-bit 1.
  const rounded = weights.map((w) => total.mul(w).div(weightSum).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
  const roundedSum = rounded.reduce((sum, r) => sum.plus(r), new Decimal(0));
  const remainder = total.minus(roundedSum); // positive, negative, or zero

  const shares: RoundedAllocation<T>[] = allocations.map((a, i) => ({ key: a.key, amount: rounded[i] }));

  if (!remainder.isZero()) {
    // "Largest allocation" = the biggest resulting dollar amount (post-rounding), ties broken
    // by input order — the literal thing the remainder is being added to or taken from.
    let largestIndex = 0;
    for (let i = 1; i < rounded.length; i++) {
      if (rounded[i].gt(rounded[largestIndex])) largestIndex = i;
    }
    shares[largestIndex] = { key: shares[largestIndex].key, amount: shares[largestIndex].amount.plus(remainder) };
  }

  return shares;
}
