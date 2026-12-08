import { z } from "zod";
import { MATURITY_ALERT_DAYS } from "../config/constants";
import { actorEntity } from "../lib/actors";
import { optionalString } from "../lib/zod";
import { maturityKindSchema } from "./kind";
import { BRAND } from "../config/brand";

// Slice 5: the admin side of maturity. Reads are for the payments roles (finance_admin, admin, super_admin); sending the investor their notice is admin | super_admin.

export const MATURITY_STATES = ["upcoming", "awaiting_settlement", "settling", "awaiting_profit_period", "settled", "all"] as const;

export const investmentIdParamsSchema = z.object({ id: z.string().uuid() });

export const listMaturityQuerySchema = z.object({
  state: z.enum(MATURITY_STATES).default("upcoming").meta({
    description:
      "upcoming = active investments with a maturity date; awaiting_settlement = matured, nothing raised yet; settling = matured, a settlement is waiting for approval; awaiting_profit_period = an early exit that has been approved and is waiting for its last profit period before it settles; settled = matured and settled; all = every one of these.",
  }),
  withinDays: z.coerce.number().int().min(0).max(3650).optional().meta({ description: `Only investments whose maturity date is at most this many days from today (the admins are told at ${MATURITY_ALERT_DAYS}). Matured ones are always inside.` }),
  noticeSent: z.enum(["true", "false"]).optional().meta({ description: "Whether the investor has been sent their maturity notice." }),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListMaturityQuery = z.infer<typeof listMaturityQuerySchema>;

export const maturityRowEntity = z
  .object({
    id: z.string().uuid().meta({ description: "The investment's id." }),
    internalRef: z.string(),
    status: z.enum(["active", "matured"]),
    state: z.enum(["upcoming", "awaiting_settlement", "settling", "awaiting_profit_period", "settled"]),
    maturityKind: maturityKindSchema.nullable(),
    investor: z.object({ id: z.string().uuid(), fullName: z.string(), rfid: z.string().nullable() }),
    package: z.object({ id: z.string().uuid(), name: z.string() }),
    principal: z.string().meta({ description: "USD to two decimal places." }),
    startDate: z.string().nullable(),
    maturityDate: z.string(),
    daysToMaturity: z.number().int().meta({ description: "Days from today to the maturity date; zero or negative once it has matured." }),
    noticeSentAt: z.string().nullable().meta({ description: "When an admin sent the investor their maturity notice; null if not yet." }),
    alertRaisedAt: z.string().nullable().meta({ description: `When the admins were told it was within ${MATURITY_ALERT_DAYS} days; null if not yet.` }),
    settlement: z.object({ id: z.string().uuid(), status: z.enum(["pending_approval", "settled"]) }).nullable(),
    request: z
      .object({ id: z.string().uuid(), status: z.enum(["requested", "plan_confirmed", "reinvestment_committed"]), option: z.enum(["withdraw", "reinvest", "partial"]) })
      .nullable()
      .meta({ description: "What the investor has asked for, if they have, and it is still open." }),
  })
  .meta({ id: "MaturityRow" });

export const listMaturityResponseSchema = z.object({
  investments: z.array(maturityRowEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const maturityNoticeResponseSchema = z
  .object({
    investmentId: z.string().uuid(),
    noticeSentAt: z.string(),
    alreadySent: z.boolean().meta({ description: "True when the notice had been sent before: nothing was sent this time and the original time is returned." }),
  })
  .meta({ id: "MaturityNoticeResult" });

// ---------- settlement ----------

const moneyOrZero = z.string().regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount");

export const raiseSettlementSchema = z.strictObject({
  advanceDeduction: moneyOrZero.optional().meta({
    description:
      `How much of the money ${BRAND.company} advanced to this investment (and has not recovered) to take out of the investor's principal, in USD. Zero or left out takes nothing: the unrecovered advance is then written off. Never more than what is outstanding (the preview says how much).`,
  }),
  reason: optionalString(z.string().trim().min(1).max(1000)).meta({ description: "Required when `advanceDeduction` is above zero. Admin-only: never shown to the investor." }),
});
export type RaiseSettlementInput = z.infer<typeof raiseSettlementSchema>;

export const settlementIdParamsSchema = z.object({ id: z.string().uuid() });

const money = z.string().meta({ description: "USD to two decimal places." });

export const settlementPreviewResponseSchema = z
  .object({
    investmentId: z.string().uuid(),
    ready: z.boolean().meta({ description: "False while anything in `blockers` stands in the way; raising a settlement is refused then." }),
    blockers: z.array(z.object({ code: z.string(), message: z.string() })),
    principal: money,
    bufferToBricketX: money.meta({ description: `Stays with ${BRAND.company}; never paid to the investor, never shown to them.` }),
    advanceOutstanding: money,
    maxAdvanceDeduction: money.meta({ description: "The most that can be entered as `advanceDeduction`." }),
  })
  .meta({ id: "SettlementPreview" });

export const settlementEntity = z
  .object({
    id: z.string().uuid(),
    investmentId: z.string().uuid(),
    kind: z.enum(["maturity", "early_exit"]),
    status: z.enum(["pending_approval", "settled", "rejected", "cancelled"]),
    phase: z
      .enum(["pending_approval", "awaiting_profit_period", "completing", "settled", "rejected", "cancelled"])
      .meta({ description: "Where it really stands. awaiting_profit_period = an early exit that has been approved (the exit is in effect) and is waiting for the profit period(s) covering its earning days to be published and applied (`awaitingProfitPeriod` says which days); completing = approved and nothing left to wait for, the next maturity pass completes it. `status` stays pending_approval until then." }),
    awaitingProfitPeriod: z
      .object({ from: z.string(), to: z.string(), periodEnd: z.string(), message: z.string() })
      .nullable()
      .meta({ description: "Only in phase awaiting_profit_period: the first and last day that need a published profit period, the end date of the period that will cover them (an existing period's own end, else the calendar quarter end), and the same in words." }),
    principalUnlocked: money,
    bufferReleased: money,
    advanceOutstanding: money,
    advanceDeducted: money,
    advanceWrittenOff: money,
    advanceReason: z.string().nullable().meta({ description: "Admin-only text. Never shown to the investor." }),
    exitDeductionsTotal: money,
    amountDue: money.meta({ description: "Principal less what was deducted: the figure the investor is shown." }),
    effectiveDate: z.string(),
    approvalRequestId: z.string().uuid().nullable(),
    raisedBy: actorEntity.nullable(),
    settledAt: z.string().nullable(),
    closedOutAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: "MaturitySettlement" });

export const settlementResponseSchema = z.object({ settlement: settlementEntity });
export const raiseSettlementResponseSchema = z.object({
  settlement: settlementEntity,
  approvalRequestId: z.string().uuid(),
});

// ---------- reinvestment ----------

const payoutFrequencyEnum = z.enum(["quarterly", "half_yearly", "yearly"]);

export const confirmPlanSchema = z.strictObject({
  packageId: z.string().uuid().meta({ description: "Any published package." }),
  amount: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount")
    .optional()
    .meta({ description: "Leave out to reinvest everything that is left of the amount due (after any live withdrawal). Give an amount for a partial reinvestment: at least $50,000 (or the package's own minimum, if higher) and less than everything; the rest is then withdrawn." }),
  chosenTenureYears: z.number().int().min(1).max(5).optional().meta({ description: "Only for the Multi-Asset Fund." }),
  payoutFrequency: payoutFrequencyEnum,
  note: optionalString(z.string().trim().min(1).max(1000)).meta({ description: "Admin-only. Never shown to the investor." }),
});
export type ConfirmPlanInput = z.infer<typeof confirmPlanSchema>;

export const requestIdParamsSchema = z.object({ id: z.string().uuid() });
export const reinvestmentParamsSchema = z.object({ newInvestmentId: z.string().uuid() });

export const REQUEST_STATES = ["awaiting_plan", "awaiting_signature", "ready_to_fund", "open", "all"] as const;
export const listRequestsQuerySchema = z.object({
  state: z.enum(REQUEST_STATES).default("open").meta({
    description:
      "awaiting_plan = the investor has asked and no terms are confirmed; awaiting_signature = terms confirmed, the investor has not signed the new agreement yet; ready_to_fund = the new agreement is signed and the reinvestment is waiting to be funded and activated; open = all three; all = everything including finished and declined.",
  }),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListRequestsQuery = z.infer<typeof listRequestsQuerySchema>;

export const adminRequestEntity = z
  .object({
    id: z.string().uuid(),
    status: z.enum(["requested", "plan_confirmed", "reinvestment_committed", "completed", "declined", "cancelled"]),
    option: z.enum(["withdraw", "reinvest", "partial"]),
    investor: z.object({ id: z.string().uuid(), fullName: z.string(), rfid: z.string().nullable() }),
    investment: z.object({ id: z.string().uuid(), internalRef: z.string(), status: z.string(), amountDue: z.string().nullable() }),
    requested: z.object({ package: z.object({ id: z.string().uuid(), name: z.string() }).nullable(), amount: z.string().nullable(), chosenTenureYears: z.number().int().nullable(), payoutFrequency: payoutFrequencyEnum.nullable(), note: z.string().nullable() }),
    plan: z
      .object({ package: z.object({ id: z.string().uuid(), name: z.string() }), amount: z.string(), chosenTenureYears: z.number().int().nullable(), payoutFrequency: payoutFrequencyEnum, confirmedBy: actorEntity.nullable(), confirmedAt: z.string() })
      .nullable(),
    adminNote: z.string().nullable().meta({ description: "Admin-only." }),
    reinvestment: z.object({ investmentId: z.string().uuid(), status: z.string(), readyToFund: z.boolean() }).nullable().meta({ description: "The new investment once the investor has started it." }),
    createdAt: z.string(),
  })
  .meta({ id: "AdminMaturityRequest" });
export const adminRequestResponseSchema = z.object({ request: adminRequestEntity });
export const listRequestsResponseSchema = z.object({ requests: z.array(adminRequestEntity), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });
export const activateReinvestmentResponseSchema = z.object({ investmentId: z.string().uuid(), status: z.string(), approvalRequestId: z.string().uuid() });

// ---------- early exit ----------

export const EXIT_DEDUCTION_CATEGORIES = ["administrative_costs", "valuation_adjustment", "liquidity_discount", "bank_charges", "legal_costs", "audit_costs", "early_withdrawal_deduction", "other"] as const;
export const EARLY_EXIT_STATUSES = ["requested", "under_review", "deferred", "conditions_attached", "approved", "rejected", "settled", "cancelled"] as const;

export const earlyExitIdParamsSchema = z.object({ id: z.string().uuid() });

export const listEarlyExitsQuerySchema = z.object({
  status: z.enum([...EARLY_EXIT_STATUSES, "awaiting_decision", "open", "all"]).default("open").meta({
    description: "awaiting_decision = requested or under review (the dashboard's count is the size of this list); open = every request not yet settled, rejected or cancelled; or one status.",
  }),
  search: optionalString(z.string().trim().min(1).max(100)).meta({
    description: "Part of an investment reference (BX-100037, or just 100037), an investor's name or email address, or an RFID (with or without the BX-RFID- prefix); not case sensitive. Narrows the list, whatever the status.",
  }),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListEarlyExitsQuery = z.infer<typeof listEarlyExitsQuerySchema>;

export const decideEarlyExitSchema = z
  .strictObject({
    decision: z.enum(["approve", "reject", "defer", "condition"]).meta({ description: "Clause 12: the company may approve, reject, defer or condition a request." }),
    noteToInvestor: optionalString(z.string().trim().min(1).max(2000)).meta({ description: "Written for the investor to read. Required to reject, defer or condition; optional to approve." }),
    conditions: optionalString(z.string().trim().min(1).max(2000)).meta({ description: "Required with `condition`: what the company would agree on." }),
    deferredUntil: optionalString(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")).meta({ description: "Optional with `defer`." }),
  })
  .superRefine((v, ctx) => {
    if (v.decision !== "approve" && !v.noteToInvestor) ctx.addIssue({ code: "custom", path: ["noteToInvestor"], message: "Say why, so the investor knows" });
    if (v.decision === "condition" && !v.conditions) ctx.addIssue({ code: "custom", path: ["conditions"], message: "Say what the conditions are" });
  });
export type DecideEarlyExitInput = z.infer<typeof decideEarlyExitSchema>;

export const raiseEarlyExitSettlementSchema = z.strictObject({
  deductions: z
    .array(
      z.strictObject({
        category: z.enum(EXIT_DEDUCTION_CATEGORIES),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount").refine((v) => parseFloat(v) > 0, "Must be greater than 0"),
        note: z.string().trim().min(1, "Say what this is for").max(1000),
      }),
    )
    .max(20)
    .meta({ description: "Costs and deductions allowed by Clause 12, each with a category and a note. An empty list means none. Admin-only: the investor is shown only the amount due." }),
  advanceDeduction: moneyOrZero.optional().meta({ description: `As for a settlement at maturity: how much of the unrecovered ${BRAND.companyWord} advance to take from the principal (0 to the amount outstanding).` }),
  reason: optionalString(z.string().trim().min(1).max(1000)).meta({ description: "Required when `advanceDeduction` is above zero. Admin-only." }),
});
export type RaiseEarlyExitSettlementInput = z.infer<typeof raiseEarlyExitSettlementSchema>;

export const adminEarlyExitEntity = z
  .object({
    id: z.string().uuid(),
    status: z.enum(EARLY_EXIT_STATUSES),
    investor: z.object({ id: z.string().uuid(), fullName: z.string(), rfid: z.string().nullable() }),
    investment: z.object({ id: z.string().uuid(), internalRef: z.string(), status: z.string(), principal: z.string(), maturityDate: z.string().nullable(), originalMaturityDate: z.string().nullable() }),
    message: z.string().meta({ description: "The investor's written request. Plain text: escape it when showing it." }),
    decisionNote: z.string().nullable(),
    conditions: z.string().nullable(),
    deferredUntil: z.string().nullable(),
    decidedBy: actorEntity.nullable(),
    decidedAt: z.string().nullable(),
    settlement: settlementEntity.extend({ deductions: z.array(z.object({ category: z.enum(EXIT_DEDUCTION_CATEGORIES), amount: z.string(), note: z.string() })) }).nullable(),
    createdAt: z.string(),
  })
  .meta({ id: "AdminEarlyExit" });
export const adminEarlyExitResponseSchema = z.object({ request: adminEarlyExitEntity });
export const listEarlyExitsResponseSchema = z.object({ requests: z.array(adminEarlyExitEntity), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });
export const raiseEarlyExitSettlementResponseSchema = z.object({ request: adminEarlyExitEntity, approvalRequestId: z.string().uuid() });

// ---------- one investment's maturity view (after the entities it is built from) ----------

export const maturityDetailEntity = z
  .object({
    investment: maturityRowEntity,
    preview: settlementPreviewResponseSchema,
    settlement: settlementEntity.nullable().meta({ description: "The settlement waiting for approval or already made; null when there is none." }),
    request: adminRequestEntity.nullable().meta({ description: "The investor's latest request (any state), with the terms an admin confirmed in `plan` and the admin-only note; null when none was made." }),
    balance: z
      .object({ amountDue: money, withdrawn: money.meta({ description: "Claimed by withdrawals that are live (everything but rejected and cancelled)." }), reinvestmentReserved: money.meta({ description: "Set aside by confirmed reinvestment terms." }), remaining: money.meta({ description: "What can still be withdrawn or reinvested." }) })
      .nullable()
      .meta({ description: "Null until the investment is settled." }),
    withdrawal: z.object({ id: z.string().uuid(), status: z.string(), amount: money }).nullable().meta({ description: "The latest live withdrawal of this investment's principal, worked at /admin/withdrawals." }),
    earlyExit: z.object({ id: z.string().uuid(), status: z.enum(EARLY_EXIT_STATUSES) }).nullable().meta({ description: "The investor's latest early exit request, read at /admin/early-exits/{id}." }),
  })
  .meta({ id: "MaturityDetail" });

