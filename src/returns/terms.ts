import { Prisma } from "../generated/prisma/client";
import type { prisma } from "../lib/prisma";
import { ValidationError } from "../errors/AppError";

// Package terms (the returns engine): the investor's annual ROI range after the company's share, and the
// investor's default share of a profit. A fixed-tenure package has ONE range (packages.roi_min / roi_max);
// a package whose tenure the investor chooses has one range per tenure (package_roi_tiers) and its
// roi_min / roi_max then hold the overall envelope, kept in step by packages/service.ts. Terms apply to NEW
// investments only: an investment freezes its range at signing.

type Db = Prisma.TransactionClient | typeof prisma;

/** The tenures an investor can choose on a dynamic package, which a tiered package must cover in full. It is
 * the same 1 to 5 years investments/schema.ts accepts. */
export const DYNAMIC_TENURE_YEARS: readonly number[] = [1, 2, 3, 4, 5];

export interface RoiRange {
  min: Prisma.Decimal;
  max: Prisma.Decimal;
}

export interface RoiTierInput {
  tenureYears: number;
  roiMin: string;
  roiMax: string;
}

/** What an investor is told when a package has no usable terms; written for them, not for a developer. */
export const PACKAGE_TERMS_INCOMPLETE_MESSAGE =
  "The return terms for this package have not been set up yet, so it cannot be invested in just now. Please contact us.";

/** "14.00% – 17.00%", or one figure when both ends are the same. Null prints as a blank on the agreement. */
export function formatRoiRange(range: RoiRange | null): string | null {
  if (!range) return null;
  const min = `${range.min.toFixed(2)}%`;
  const max = `${range.max.toFixed(2)}%`;
  return min === max ? min : `${min} – ${max}`;
}

export function sameRange(a: RoiRange | null, b: RoiRange | null): boolean {
  if (a === null || b === null) return a === b;
  return a.min.equals(b.min) && a.max.equals(b.max);
}

/** The range a package gives an investment with this tenure: a fixed package's own range, or a dynamic
 * package's tier for the tenure chosen. Null when there is none (the investor cannot invest, and an
 * existing investment cannot be given one by guesswork). */
export async function resolveRoiRange(
  db: Db,
  pkg: { id: string; isDynamic: boolean; roiMin: Prisma.Decimal | null; roiMax: Prisma.Decimal | null },
  chosenTenureYears: number | null,
): Promise<RoiRange | null> {
  if (pkg.isDynamic) {
    if (chosenTenureYears == null) return null;
    const tier = await db.packageRoiTier.findUnique({ where: { packageId_tenureYears: { packageId: pkg.id, tenureYears: chosenTenureYears } } });
    return tier ? { min: tier.roiMin, max: tier.roiMax } : null;
  }
  return pkg.roiMin !== null && pkg.roiMax !== null ? { min: pkg.roiMin, max: pkg.roiMax } : null;
}

const dec = (v: string | Prisma.Decimal) => new Prisma.Decimal(v.toString());

/**
 * Checks the terms a save would leave a package with (the merged state, never just what the request sent),
 * and returns the roi_min / roi_max to store. Refuses, in plain words: a range with its minimum above its
 * maximum (against the STORED value too: a request that sends only one end is judged against the other),
 * only one end set, tiers on a fixed package, a tier outside the tenures offered, a tenure twice, and a dynamic
 * package given a range of its own beside its tiers (its range is the envelope of the tiers).
 */
export function validateAndDeriveTerms(input: {
  isDynamic: boolean;
  roiMin: string | Prisma.Decimal | null;
  roiMax: string | Prisma.Decimal | null;
  /** The tiers the package will have after the save (null = none). */
  tiers: RoiTierInput[] | null;
  /** True when this request itself sent roiMin or roiMax. */
  sentOwnRange: boolean;
}): { roiMin: Prisma.Decimal | null; roiMax: Prisma.Decimal | null } {
  const issues: { field: string; message: string }[] = [];
  const tiers = input.tiers ?? [];

  if (!input.isDynamic && tiers.length > 0) {
    issues.push({ field: "roiTiers", message: "Only a package whose tenure the investor chooses has a range per tenure; a fixed-tenure package has one range." });
  }
  if (input.isDynamic && tiers.length > 0 && input.sentOwnRange) {
    issues.push({ field: "roiMin", message: "A package with a range per tenure takes its overall range from those tiers, so roiMin and roiMax cannot be set beside them." });
  }
  const seen = new Set<number>();
  for (const t of tiers) {
    if (!DYNAMIC_TENURE_YEARS.includes(t.tenureYears)) {
      issues.push({ field: "roiTiers", message: `A tenure of ${t.tenureYears} years is not offered; the tenures are ${DYNAMIC_TENURE_YEARS.join(", ")} years.` });
    }
    if (seen.has(t.tenureYears)) issues.push({ field: "roiTiers", message: `There are two ranges for ${t.tenureYears} years; each tenure has one.` });
    seen.add(t.tenureYears);
    if (dec(t.roiMin).gt(dec(t.roiMax))) {
      issues.push({ field: "roiTiers", message: `The ${t.tenureYears}-year range has its minimum above its maximum.` });
    }
  }

  let roiMin: Prisma.Decimal | null = input.roiMin === null ? null : dec(input.roiMin);
  let roiMax: Prisma.Decimal | null = input.roiMax === null ? null : dec(input.roiMax);
  if (input.isDynamic && tiers.length > 0) {
    roiMin = tiers.reduce((m, t) => (dec(t.roiMin).lt(m) ? dec(t.roiMin) : m), dec(tiers[0].roiMin));
    roiMax = tiers.reduce((m, t) => (dec(t.roiMax).gt(m) ? dec(t.roiMax) : m), dec(tiers[0].roiMax));
  } else {
    if ((roiMin === null) !== (roiMax === null)) {
      issues.push({ field: roiMin === null ? "roiMin" : "roiMax", message: "A range needs both its minimum and its maximum." });
    } else if (roiMin !== null && roiMax !== null && roiMin.gt(roiMax)) {
      issues.push({ field: "roiMax", message: `The minimum (${roiMin.toFixed(2)}%) cannot be above the maximum (${roiMax.toFixed(2)}%).` });
    }
  }
  if (issues.length > 0) throw new ValidationError({ issues });
  return { roiMin, roiMax };
}

/** True when the terms are complete enough to publish and to sell: a fixed package has its range, a dynamic
 * one has a tier for every tenure offered. */
export function termsComplete(input: { isDynamic: boolean; roiMin: unknown; roiMax: unknown; tiers: { tenureYears: number }[] }): boolean {
  if (input.isDynamic) {
    const have = new Set(input.tiers.map((t) => t.tenureYears));
    return DYNAMIC_TENURE_YEARS.every((y) => have.has(y));
  }
  return input.roiMin != null && input.roiMax != null;
}
