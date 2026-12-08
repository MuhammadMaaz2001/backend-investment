import { Prisma } from "../generated/prisma/client";

// The returns calculation, as ONE pure function: the preview and the accrual job both call it, so what an
// approver is shown and what is posted can never be worked out two ways. No database, no clock, no I/O.
//
// For one investment over one profit period (Slice 4 plan, section 3):
//   gross  = principal x annual rate x days / 365            (rounded to cents; negative for a loss)
//   actual = gross x investor share, the company keeps the rest (gross >= 0)   |   the whole loss (gross < 0)
//   floor  = principal x ROI minimum x days / 365,  cap = principal x ROI maximum x days / 365
//   actual above the cap : credit the cap. The excess repays this investment's outstanding the company advance
//                          first, then goes to its buffer.
//   actual in the range  : credit the actual share.
//   actual below the floor, or a loss: credit the floor. The shortfall comes from this investment's buffer
//                          first, then is advanced by the company. The shortfall has two parts, kept apart: the
//                          floor top-up (the floor less the profit made) and the loss covered (the loss
//                          itself). The buffer is applied to the floor top-up first, then to the loss.
// Every money figure is rounded once, half-up (away from zero), from exact inputs; everything after that is
// an exact difference of cent values, so nothing is ever rounded twice and the parts always sum.

// decimal.js at a precision well beyond principal x rate x days, so nothing is lost before the one rounding.
const D = Prisma.Decimal.clone({ precision: 60 });
type Dec = InstanceType<typeof D>;
const ZERO = new D(0);

const toD = (v: Prisma.Decimal | string | number): Dec => new D(v.toString());
const toP = (d: Dec): Prisma.Decimal => new Prisma.Decimal(d.toString());
const cents = (d: Dec): Dec => d.toDecimalPlaces(2, D.ROUND_HALF_UP);
const min = (a: Dec, b: Dec): Dec => (a.lte(b) ? a : b);
const max = (a: Dec, b: Dec): Dec => (a.gte(b) ? a : b);

export type DistributionOutcomeKind = "above_cap" | "in_range" | "below_floor" | "loss";

export interface ReturnsInput {
  principal: Prisma.Decimal | string;
  /** Annual profit rate in percent. May be negative; never below -100. */
  rateAnnualPct: Prisma.Decimal | string;
  /** The investor's share of a profit, in percent (0 to 100). */
  investorSharePct: Prisma.Decimal | string;
  roiMinAnnualPct: Prisma.Decimal | string;
  roiMaxAnnualPct: Prisma.Decimal | string;
  daysActive: number;
  bufferBefore: Prisma.Decimal | string;
  advanceBefore: Prisma.Decimal | string;
}

export interface ReturnsResult {
  grossAmount: Prisma.Decimal;
  actualInvestorShare: Prisma.Decimal;
  bricketxShare: Prisma.Decimal;
  floorAmount: Prisma.Decimal;
  capAmount: Prisma.Decimal;
  creditedAmount: Prisma.Decimal;
  outcome: DistributionOutcomeKind;
  /** The floor top-up: the floor less the profit made (never negative); zero unless below the floor. */
  floorTopupAmount: Prisma.Decimal;
  /** The loss itself, when there was one; zero otherwise. */
  lossCoveredAmount: Prisma.Decimal;
  bufferAdded: Prisma.Decimal;
  bufferUsed: Prisma.Decimal;
  advanceAdded: Prisma.Decimal;
  advanceFloorPart: Prisma.Decimal;
  advanceLossPart: Prisma.Decimal;
  advanceRepaid: Prisma.Decimal;
  bufferBefore: Prisma.Decimal;
  bufferAfter: Prisma.Decimal;
  advanceBefore: Prisma.Decimal;
  advanceAfter: Prisma.Decimal;
  /** What this distribution moves in the pool in all: gross + new advance - advance repaid. Positive = a debit. */
  poolNetAmount: Prisma.Decimal;
}

export class ReturnsInputError extends Error {}

function assertInput(i: { principal: Dec; rate: Dec; share: Dec; roiMin: Dec; roiMax: Dec; buffer: Dec; advance: Dec }, days: number) {
  const fail = (m: string): never => {
    throw new ReturnsInputError(m);
  };
  if (!i.principal.isFinite() || i.principal.lte(0)) fail("principal must be a positive amount");
  if (!i.rate.isFinite() || i.rate.lt(-100)) fail("the annual profit rate cannot be below -100");
  if (!i.share.isFinite() || i.share.lt(0) || i.share.gt(100)) fail("the investor share must be between 0 and 100");
  if (!i.roiMin.isFinite() || i.roiMin.lt(0) || i.roiMax.lt(i.roiMin)) fail("the ROI range needs 0 <= minimum <= maximum");
  if (!Number.isInteger(days) || days < 0) fail("days must be a whole number of at least 0");
  if (i.buffer.lt(0) || i.advance.lt(0)) fail("the running buffer and advance cannot be negative");
}

export function calculateReturns(input: ReturnsInput): ReturnsResult {
  const principal = toD(input.principal);
  const rate = toD(input.rateAnnualPct);
  const share = toD(input.investorSharePct);
  const roiMin = toD(input.roiMinAnnualPct);
  const roiMax = toD(input.roiMaxAnnualPct);
  const buffer = toD(input.bufferBefore);
  const advance = toD(input.advanceBefore);
  assertInput({ principal, rate, share, roiMin, roiMax, buffer, advance }, input.daysActive);
  const days = new D(input.daysActive);

  const gross = cents(principal.mul(rate).mul(days).div(36500));
  const actual = gross.gte(0) ? cents(gross.mul(share).div(100)) : gross;
  const bricketx = gross.gte(0) ? gross.minus(actual) : ZERO;
  const floor = cents(principal.mul(roiMin).mul(days).div(36500));
  const cap = cents(principal.mul(roiMax).mul(days).div(36500));

  let outcome: DistributionOutcomeKind;
  let credited = actual;
  let floorTopup = ZERO;
  let lossCovered = ZERO;
  let bufferAdded = ZERO;
  let bufferUsed = ZERO;
  let advanceRepaid = ZERO;
  let advanceFloorPart = ZERO;
  let advanceLossPart = ZERO;

  if (actual.gt(cap)) {
    outcome = "above_cap";
    credited = cap;
    const excess = actual.minus(cap);
    advanceRepaid = min(excess, advance);
    bufferAdded = excess.minus(advanceRepaid);
  } else if (actual.gte(floor)) {
    outcome = "in_range";
  } else {
    outcome = gross.lt(0) ? "loss" : "below_floor";
    credited = floor;
    floorTopup = floor.minus(max(actual, ZERO));
    lossCovered = max(actual.neg(), ZERO);
    const onFloor = min(floorTopup, buffer);
    const onLoss = min(lossCovered, buffer.minus(onFloor));
    bufferUsed = onFloor.plus(onLoss);
    advanceFloorPart = floorTopup.minus(onFloor);
    advanceLossPart = lossCovered.minus(onLoss);
  }
  const advanceAdded = advanceFloorPart.plus(advanceLossPart);

  return {
    grossAmount: toP(gross),
    actualInvestorShare: toP(actual),
    bricketxShare: toP(bricketx),
    floorAmount: toP(floor),
    capAmount: toP(cap),
    creditedAmount: toP(credited),
    outcome,
    floorTopupAmount: toP(floorTopup),
    lossCoveredAmount: toP(lossCovered),
    bufferAdded: toP(bufferAdded),
    bufferUsed: toP(bufferUsed),
    advanceAdded: toP(advanceAdded),
    advanceFloorPart: toP(advanceFloorPart),
    advanceLossPart: toP(advanceLossPart),
    advanceRepaid: toP(advanceRepaid),
    bufferBefore: toP(buffer),
    bufferAfter: toP(buffer.plus(bufferAdded).minus(bufferUsed)),
    advanceBefore: toP(advance),
    advanceAfter: toP(advance.plus(advanceAdded).minus(advanceRepaid)),
    poolNetAmount: toP(gross.plus(advanceAdded).minus(advanceRepaid)),
  };
}

// ---------------------------------------------------------------- days

const DAY_MS = 24 * 60 * 60 * 1000;

/** A calendar day (a UTC date, no time) as a whole number of days since 1970-01-01. */
export function dayNumber(date: Date): number {
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / DAY_MS);
}

/** Days in a period, counting both its first and its last day. */
export function daysInPeriod(periodStart: Date, periodEnd: Date): number {
  return dayNumber(periodEnd) - dayNumber(periodStart) + 1;
}

/**
 * The days an investment earns in a period: from its start date (the activation day counts) up to but NOT
 * including its maturity date, clipped to the period, both of whose ends count. Zero when they do not meet.
 * A one-year term is therefore 365 days; one that contains 29 February is 366, and actual/365 pays 366/365
 * of the annual rate - by design.
 */
export function daysActive(periodStart: Date, periodEnd: Date, startDate: Date, maturityDate: Date): number {
  const first = Math.max(dayNumber(periodStart), dayNumber(startDate));
  const last = Math.min(dayNumber(periodEnd), dayNumber(maturityDate) - 1);
  return Math.max(0, last - first + 1);
}
