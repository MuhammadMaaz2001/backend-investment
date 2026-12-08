import { z } from "zod";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { BRAND } from "../config/brand";

// ==========================================================
// Admin-facing returns endpoints: profit periods (draft, preview, raise, reverse) and the returns history of
// an investment. ADMIN ONLY: nothing here, and nothing derived from it, may appear in an investor-facing
// response - tests/returns/investor-visibility.test.ts holds that for every investor endpoint.
// ==========================================================

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date such as 2026-09-30")
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, "Not a real date");

/** An annual percentage: up to 3 digits before the point, 4 after, may be negative, never below -100. */
const rateString = z
  .string()
  .regex(/^-?\d{1,3}(\.\d{1,4})?$/, "Must be a percentage such as 12.5 or -4.25")
  .refine((v) => parseFloat(v) >= -100, "A rate cannot be below -100");

const sharePctString = z
  .string()
  .regex(/^\d{1,3}(\.\d{1,2})?$/, "Must be a percentage between 0 and 100")
  .refine((v) => parseFloat(v) <= 100, "Cannot be above 100");

export const periodIdParamSchema = z.object({ id: z.string().uuid() });

export const createPeriodSchema = z.strictObject({
  packageId: z.string().uuid(),
  periodStart: dateString,
  periodEnd: dateString,
  rateAnnual: rateString.meta({ description: "The ANNUAL profit rate for the package over the period, in percent. May be negative (a loss), never below -100." }),
  investorSharePct: optionalString(sharePctString).meta({ description: "The investor's share of a profit, in percent. Omitted = the package's default; a different figure needs splitReason." }),
  splitReason: optionalString(z.string().trim().min(1).max(1000)),
});
export type CreatePeriodInput = z.infer<typeof createPeriodSchema>;

export const updatePeriodSchema = z
  .strictObject({
    periodStart: dateString.optional(),
    periodEnd: dateString.optional(),
    rateAnnual: rateString.optional(),
    investorSharePct: optionalString(sharePctString),
    splitReason: optionalString(z.string().trim().min(1).max(1000)),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: "Send at least one field to change" });
export type UpdatePeriodInput = z.infer<typeof updatePeriodSchema>;

export const listPeriodsQuerySchema = z.object({
  packageId: optionalString(z.string().uuid()),
  status: optionalString(z.enum(["draft", "pending_approval", "published", "reversed"])),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListPeriodsQueryInput = z.infer<typeof listPeriodsQuerySchema>;

export const nextPeriodQuerySchema = z.object({ packageId: z.string().uuid() });
export type NextPeriodQueryInput = z.infer<typeof nextPeriodQuerySchema>;

export const reversePeriodSchema = z.strictObject({
  reason: z.string().trim().min(5, "Say why the period is being reversed").max(1000),
});
export type ReversePeriodInput = z.infer<typeof reversePeriodSchema>;

export const raisePeriodSchema = z.strictObject({
  remarks: optionalString(z.string().trim().max(1000)),
});
export type RaisePeriodInput = z.infer<typeof raisePeriodSchema>;

export const investmentIdParamSchema = z.object({ id: z.string().uuid() });

export const setRoiRangeSchema = z.strictObject({
  roiMin: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Must be a percentage such as 14 or 14.5"),
  roiMax: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Must be a percentage such as 17 or 17.5"),
  reason: z.string().trim().min(5, "A reason is required").max(1000),
});
export type SetRoiRangeInput = z.infer<typeof setRoiRangeSchema>;

// ---------------------------------------------------------------- responses

const money = z.string();

const previewRowEntity = z.object({
  investmentId: z.string().uuid(),
  internalRef: z.string(),
  investorId: z.string().uuid(),
  investorName: z.string(),
  investorRfid: z.string().nullable(),
  principal: money,
  startDate: z.string(),
  maturityDate: z.string(),
  daysInPeriod: z.number().int(),
  daysActive: z.number().int().meta({ description: "Days this investment earned in the period: its start date up to, not including, its maturity date, clipped to the period." }),
  roiMinAnnual: z.string().meta({ description: "The ROI range the investment signed with (percent)." }),
  roiMaxAnnual: z.string(),
  grossAmount: money.meta({ description: "principal x annual rate x days / 365. Negative for a loss." }),
  actualInvestorShare: money.meta({ description: "The investor's share of a profit; the whole loss for a loss." }),
  bricketxShare: money.meta({ description: `What ${BRAND.company} keeps of a profit; 0 in a loss.` }),
  floorAmount: money,
  capAmount: money,
  creditedAmount: money.meta({ description: "What the investor is credited for the period: the cap, the actual share, or the floor." }),
  outcome: z.enum(["above_cap", "in_range", "below_floor", "loss"]),
  floorTopupAmount: money.meta({ description: "How far the profit made fell short of the floor (0 unless below it), before the buffer." }),
  lossCoveredAmount: money.meta({ description: "The loss itself, when the period made one, before the buffer." }),
  bufferAdded: money,
  bufferUsed: money,
  advanceAdded: money.meta({ description: `${BRAND.Company}'s new advance = advanceFloorPart + advanceLossPart.` }),
  advanceFloorPart: money.meta({ description: "The part of the new advance that took the credit up to the floor." }),
  advanceLossPart: money.meta({ description: "The part of the new advance that covered the loss." }),
  advanceRepaid: money,
  bufferBefore: money,
  bufferAfter: money,
  advanceBefore: money,
  advanceAfter: money,
});

const previewTotalsEntity = z.object({
  investments: z.number().int(),
  grossAmount: money,
  actualInvestorShare: money,
  bricketxShare: money,
  creditedAmount: money,
  bufferAdded: money,
  bufferUsed: money,
  advanceAdded: money.meta({ description: `What ${BRAND.company} would advance of its own money in all.` }),
  advanceFloorPart: money,
  advanceLossPart: money,
  advanceRepaid: money,
  bricketxFundingNet: money.meta({ description: `New advances less advances repaid: the net of ${BRAND.company}'s own money going into the pool.` }),
  byOutcome: z.record(z.string(), z.number().int()),
});

export const periodPreviewEntity = z
  .object({
    source: z.enum(["calculated", "stored"]).meta({ description: "calculated = worked out now from today's records (draft or waiting for approval). stored = the distributions actually written (published or reversed)." }),
    daysInPeriod: z.number().int(),
    rows: z.array(previewRowEntity),
    unresolved: z.array(z.object({ investmentId: z.string().uuid(), internalRef: z.string(), reason: z.string() })).meta({ description: "Investments in scope that cannot be calculated (no ROI range on record). Publishing is refused until none remain." }),
    totals: previewTotalsEntity,
    warnings: z.array(z.string()).meta({ description: "Plain sentences that do not stop anything: for example a gap since the previous period." }),
    blockers: z
      .array(z.object({ code: z.string(), message: z.string() }))
      .meta({
        description:
          "Every reason the server will refuse to raise this period for publishing (and, at approval, to publish it), each with a stable `code` and a plain `message` to show as it is. Codes: period_not_draft, period_not_ended, earlier_period_not_published, earlier_period_accruing, roi_range_missing, no_active_investment, period_overlap. The raise is refused (409 PERIOD_NOT_READY) with exactly this list in `error.details.blockers`.",
      }),
    canRaise: z.boolean().meta({ description: "True when `blockers` is empty: the period is a draft and raising it will not be refused." }),
  })
  .meta({ id: "ProfitPeriodPreview" });

const termsSummaryEntity = z.object({
  packageId: z.string().uuid(),
  name: z.string(),
  isDynamic: z.boolean(),
  tenureYears: z.number().int().nullable(),
  defaultInvestorSharePct: z.string(),
  roiMin: z.string().nullable(),
  roiMax: z.string().nullable(),
  roiTiers: z.array(z.object({ tenureYears: z.number().int(), roiMin: z.string(), roiMax: z.string() })),
});

export const profitPeriodEntity = z
  .object({
    id: z.string().uuid(),
    package: z.object({ id: z.string().uuid(), name: z.string() }),
    periodStart: z.string(),
    periodEnd: z.string(),
    rateAnnual: z.string().meta({ description: "Annual profit rate in percent, 4 decimal places. May be negative." }),
    investorSharePct: z.string(),
    packageDefaultSharePct: z.string().meta({ description: "The package's default share when the period was last saved." }),
    splitReason: z.string().nullable(),
    status: z.enum(["draft", "pending_approval", "published", "reversed"]),
    createdBy: actorEntity.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    approvalRequestId: z.string().uuid().nullable(),
    publishedAt: z.string().nullable(),
    publishedBy: actorEntity.nullable(),
    accrualCompletedAt: z.string().nullable().meta({ description: "Set when every investment's distribution has been written. Null while a published period is still being accrued." }),
    reversedAt: z.string().nullable(),
    reversedBy: actorEntity.nullable(),
    reversalApprovalRequestId: z.string().uuid().nullable(),
  })
  .meta({ id: "ProfitPeriod" });

export const periodDetailResponseSchema = z.object({
  period: profitPeriodEntity,
  terms: termsSummaryEntity.meta({ description: "A read-only summary of the package's terms, so a finance admin (who cannot open the package screens) can see what applies." }),
  distributionCount: z.number().int(),
});
export const periodResponseSchema = z.object({ period: profitPeriodEntity });
export const nextPeriodResponseSchema = z
  .object({
    packageId: z.string().uuid(),
    ready: z.boolean().meta({ description: "True when firstDay..lastDay can be drafted and, as far as its dates go, raised: it has ended, overlaps no live period and some investment earned in it." }),
    firstDay: z.string().nullable().meta({ description: "The day after the package's latest published or waiting period; with none, the earliest start date of an active or matured investment. Null when no investment has been activated." }),
    lastDay: z.string().nullable().meta({ description: "The latest calendar quarter end (31 Mar, 30 Jun, 30 Sep, 31 Dec) before today and on or after firstDay. Null when no quarter has ended since firstDay." }),
    label: z.string().nullable().meta({ description: 'The quarters the window covers, e.g. "Q3 2026" or "Q2–Q3 2026". Null when lastDay is.' }),
    previousPeriod: z
      .object({ id: z.string().uuid(), periodStart: z.string(), periodEnd: z.string(), status: z.enum(["published", "pending_approval"]) })
      .nullable()
      .meta({ description: "The period the suggestion follows on from. One still waiting for approval must be published before the suggestion can be raised." }),
    reason: z
      .object({ code: z.enum(["no_active_investment", "period_not_ended", "period_overlap"]), message: z.string() })
      .nullable()
      .meta({ description: "Why ready is false, with a plain message to show as it is. period_overlap = a draft already covers some of the dates. Null when ready." }),
    nextQuarterEnd: z.string().nullable().meta({ description: "When ready is false for period_not_ended or no_active_investment: the next quarter end, after which a suggestion can be made. Null otherwise." }),
  })
  .meta({ id: "NextProfitPeriod" });
export const periodsDueResponseSchema = z
  .object({
    packages: z.array(
      z.object({
        packageId: z.string().uuid(),
        packageName: z.string(),
        firstDay: z.string().meta({ description: "The suggested period's first day, as GET /admin/profit-periods/next gives it." }),
        lastDay: z.string().meta({ description: "The suggested period's last day: the latest quarter end that has passed." }),
        label: z.string().meta({ description: 'The quarters the window covers, e.g. "Q3 2026".' }),
      }),
    ),
    total: z.number().int().meta({ description: "How many packages are listed: the dashboard's profit_periods_due count." }),
  })
  .meta({ id: "ProfitPeriodsDue" });
export const periodListResponseSchema = z.object({
  periods: z.array(profitPeriodEntity.extend({ distributionCount: z.number().int() })),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});
export const periodPreviewResponseSchema = z.object({ preview: periodPreviewEntity });
export const raisePeriodResponseSchema = z.object({
  period: profitPeriodEntity,
  approvalRequest: z.object({ id: z.string().uuid(), status: z.string(), directBySuperAdmin: z.boolean() }).meta({ description: "directBySuperAdmin true = the super admin raised it and it was published at once." }),
});

const distributionEntity = previewRowEntity
  .omit({ investorId: true, investorName: true, investorRfid: true, internalRef: true, startDate: true, maturityDate: true })
  .extend({
    id: z.string().uuid(),
    profitPeriodId: z.string().uuid(),
    periodStart: z.string(),
    periodEnd: z.string(),
    rateAnnual: z.string(),
    investorSharePct: z.string(),
    status: z.enum(["pending", "accrued", "paid", "reversed"]),
    ledgerTransactionId: z.string().uuid().nullable(),
    reversalLedgerTransactionId: z.string().uuid().nullable(),
    createdAt: z.string(),
  });

export const investmentReturnsResponseSchema = z
  .object({
    investment: z.object({
      id: z.string().uuid(),
      internalRef: z.string(),
      status: z.string(),
      principal: z.string(),
      startDate: z.string().nullable(),
      maturityDate: z.string().nullable(),
      packageName: z.string(),
      roiMinAnnual: z.string().nullable(),
      roiMaxAnnual: z.string().nullable(),
    }),
    balances: z.object({
      buffer: z.string().meta({ description: "Profit above the cap held for the investor, released at maturity (Slice 5)." }),
      advance: z.string().meta({ description: `What ${BRAND.company} has advanced on this investment and not yet recovered.` }),
    }),
    distributions: z.array(distributionEntity).meta({ description: "Newest period first; reversed ones included and marked." }),
  })
  .meta({ id: "InvestmentReturns" });

export const roiRangeResponseSchema = z.object({
  investment: z.object({ id: z.string().uuid(), internalRef: z.string(), roiMinAnnual: z.string(), roiMaxAnnual: z.string() }),
});

export const balancesCheckResponseSchema = z
  .object({
    investorsChecked: z.number().int(),
    consistent: z.boolean().meta({ description: "True when, for every investor, their investments' current buffer and advance add up to their ledger accounts." }),
    mismatches: z.array(
      z.object({
        investorId: z.string().uuid(),
        buffer: z.object({ perInvestment: z.string(), ledger: z.string() }),
        advance: z.object({ perInvestment: z.string(), ledger: z.string() }),
      }),
    ),
  })
  .meta({ id: "ReturnsBalancesCheck" });
