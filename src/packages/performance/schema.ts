import { z } from "zod";
import { PackagePerformanceStatus } from "../../generated/prisma/client";
import { actorEntity } from "../../lib/actors";

// ==========================================================
// Historical performance on package pages. Admin: /admin/packages/{id}/performance (admin | super_admin read and raise; another admin or the
// super admin approves in the Approval Center) and /admin/package-performance/settings (read admin | super_admin, change super_admin only).
// Investor: GET /packages/{id}/performance (investor roles only; agents never see it).
// ==========================================================

const statusEnum = z.enum(Object.values(PackagePerformanceStatus) as [PackagePerformanceStatus, ...PackagePerformanceStatus[]]);

export const performanceYearParamsSchema = z.object({
  id: z.string().uuid(),
  year: z.coerce.number().int().min(2000).max(2200).meta({ description: "The calendar year, e.g. 2025." }),
});

export const savePerformanceSettingsSchema = z.strictObject({
  minInvestors: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .nullable()
    .meta({ description: "The fewest distinct investors a year must have been credited to before its figure can be raised or approved. null goes back to the default (5)." }),
});
export type SavePerformanceSettingsInput = z.infer<typeof savePerformanceSettingsSchema>;

// --- response shapes ---

const blocker = z.object({ code: z.string(), message: z.string().meta({ description: "Plain words for the admin; show as-is." }) });
const pctOneDecimal = z.string().meta({ description: "A percentage with one decimal, e.g. \"14.6\"." });
const pctTwoDecimals = z.string().meta({ description: "A percentage with two decimals, e.g. \"14.00\"." });
const yearHeader = {
  year: z.number().int(),
  from: z.string().meta({ description: "The first day the figure covers (YYYY-MM-DD): 1 January, or the package's first earning day in its first year." }),
  to: z.string().meta({ description: "Always 31 December of the year." }),
  partial: z.boolean().meta({ description: "True for a first year that starts after 1 January (shown \"From <date>\")." }),
  label: z.string().meta({ description: "What to show beside the figure: \"2025\", or \"From 14 March 2025\" for a partial first year." }),
};

export const performanceYearEntity = z
  .object({
    id: z.string().uuid(),
    ...yearHeader,
    status: statusEnum.meta({ description: "pending_approval (waiting for a second person), published (investors see it), rejected, withdrawn (by its maker, or by the system when a period in the year was reversed before approval), retracted (a period in the year was reversed after it was published)." }),
    averageAnnualReturnPct: pctOneDecimal,
    investorCount: z.number().int().meta({ description: "Distinct investors credited in the year." }),
    minInvestors: z.number().int().meta({ description: "The minimum in force when it was raised." }),
    creditedTotal: z.string().meta({ description: "USD credited to investors over the year's days (admin only)." }),
    capitalDays: z.string().meta({ description: "Capital x days over the year (admin only); figure = creditedTotal / (capitalDays / 365) x 100." }),
    rangeMinPct: pctTwoDecimals.meta({ description: "The lowest signed minimum annual return among the investments counted." }),
    rangeMaxPct: pctTwoDecimals.meta({ description: "The highest signed maximum annual return among the investments counted." }),
    approvalRequestId: z.string().uuid(),
    raisedBy: actorEntity.nullable(),
    raisedAt: z.string().datetime(),
    decidedAt: z.string().datetime().nullable(),
    publishedAt: z.string().datetime().nullable(),
    retractedAt: z.string().datetime().nullable(),
    retractedByPeriodId: z.string().uuid().nullable().meta({ description: "The reversed profit period that retracted it." }),
  })
  .meta({ id: "PackagePerformanceYear" });

export const adminPerformanceResponseSchema = z.object({
  package: z.object({ id: z.string().uuid(), name: z.string(), status: z.string() }),
  minInvestors: z.number().int().meta({ description: "The setting in force now." }),
  years: z.array(
    z.object({
      ...yearHeader,
      current: performanceYearEntity.nullable().meta({ description: "The live figure: waiting for approval or published. Null when there is none." }),
      preview: z
        .object({
          averageAnnualReturnPct: pctOneDecimal,
          investorCount: z.number().int(),
          creditedTotal: z.string(),
          capitalDays: z.string(),
          rangeMinPct: pctTwoDecimals,
          rangeMaxPct: pctTwoDecimals,
        })
        .nullable()
        .meta({ description: "When there is no live figure: what raising the year now would give (null when nothing was credited). Shown even while blocked, for information." }),
      canRaise: z.boolean().meta({ description: "True when there is no live figure and `blockers` is empty." }),
      blockers: z.array(blocker).meta({ description: "Exactly what POST .../performance/{year} would refuse with (409 PERFORMANCE_NOT_READY, `error.details.blockers`). Empty when there is a live figure." }),
      history: z.array(performanceYearEntity).meta({ description: "Figures for this year that are no longer live (rejected, withdrawn, retracted), newest first." }),
    }),
  ),
});

export const raisePerformanceResponseSchema = z.object({
  performanceYear: performanceYearEntity,
  approvalRequest: z.object({ id: z.string().uuid(), status: z.string(), directBySuperAdmin: z.boolean() }),
});

export const performanceSettingsResponseSchema = z.object({
  settings: z.object({
    minInvestors: z.number().int(),
    defaultMinInvestors: z.number().int(),
    updatedAt: z.string().datetime().nullable(),
    updatedBy: actorEntity.nullable(),
  }),
});

export const investorPerformanceResponseSchema = z.object({
  package: z.object({ id: z.string().uuid(), name: z.string() }),
  years: z
    .array(z.object({ ...yearHeader, averageAnnualReturnPct: pctOneDecimal.meta({ description: "The average annual return credited to the package's investors that year, one decimal." }) }))
    .meta({ description: "Published figures only, newest year first. Empty when there are none (show nothing)." }),
  footnote: z.string().meta({ description: "The fixed footnote to show with the figures, as-is (wording pending legal review)." }),
});
