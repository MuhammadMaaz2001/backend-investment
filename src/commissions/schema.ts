import { z } from "zod";
import { INVESTOR_HOLD_REASONS, investorHoldText } from "../lib/investorHoldReason";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { manualPaymentViewSchema, switchOptionsFields } from "../payments/manualView";

// ==========================================================
// Admin-facing commission endpoints: settings, tiers, commissions and their explanations (assessments), batches, payments,
// debts. ADMIN ONLY: nothing here may appear in an investor-facing response (tests/returns/investor-visibility.test.ts), and
// an agent sees only their own commissions through /agent (agents/portalSchema.ts).
// ==========================================================

const money = (description: string) => z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "Must be an amount such as 250000 or 250000.00").meta({ description });
const pagination = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };

export const idParamSchema = z.object({ id: z.string().uuid() });

// --- settings ---

const nullableInt = (min: number, max: number) => z.number().int().min(min).max(max).nullable();
export const updateCommissionSettingsSchema = z
  .strictObject({
    floorAmount: money("The investor's running total under the agent must reach this for a commission. null = the default (250,000).").nullable(),
    payableAfterDays: nullableInt(0, 3650).meta({ description: "Days after activation until a commission may be paid. null = the default (0)." }),
    clawbackPeriodMonths: nullableInt(0, 120).meta({ description: "An early exit within this many months of activation takes the commission back. null = the default (12)." }),
    minimumPayment: money("A batch pays an agent only when what is due reaches this. null = the default (0).").nullable(),
    holdPaymentWhileLapsed: z.boolean().nullable().meta({ description: "Payment of earned commission waits while the agent is lapsed. null = the default (on)." }),
    taxWithholdingPct: z.literal(0).nullable().meta({ description: "Tax withheld on commission, in percent. Only 0 is accepted until the tax advisors give a rate." }),
    capabilityMinInvestors: nullableInt(0, 100000).meta({ description: "Minimum eligible investors per review period. null = no target." }),
    capabilityMinClearedCapital: money("Minimum cleared capital per review period, in US dollars. null = no target.").nullable(),
    capabilityReviewMonths: nullableInt(1, 120).meta({ description: "Months in a review period. Needed when a target is set." }),
    licenceAlertDays: nullableInt(1, 365).meta({ description: "Days before a licence expires that admins and the agent are told. null = the default (30)." }),
  })
  .partial();
export type UpdateCommissionSettingsInput = z.infer<typeof updateCommissionSettingsSchema>;

// --- tiers ---

export const replaceTiersSchema = z.strictObject({
  tiers: z
    .array(
      z.strictObject({
        minAmount: money("The tier starts at this amount of the investor's running total under the agent."),
        maxAmount: money("Shown to people; the tier a total reaches is the one with the highest start at or below it.").nullable().optional(),
        rate: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Must be a percentage such as 2.5").refine((v) => Number(v) > 0 && Number(v) <= 100, "Must be above 0 and at most 100"),
      }),
    )
    .min(1, "Give at least one tier")
    .max(20),
});
export type ReplaceTiersInput = z.infer<typeof replaceTiersSchema>;

// --- reads ---

const COMMISSION_STATUSES = ["accrued", "pending_approval", "approved", "paid", "clawed_back"] as const;
const PAYMENT_STATUSES = ["scheduled", "pending_approval", "approved", "held", "sent", "paid", "settled_by_offset", "failed", "returned", "cancelled"] as const;
const HOLD_REASONS = ["agent_not_active", "agent_lapsed", "no_bank_account", "bank_details_not_valid", "bank_details_changed", "admin_hold", "returned_by_bank"] as const;
const BATCH_STATUSES = ["draft", "pending_approval", "approved", "rejected", "withdrawn"] as const;
const OUTCOMES = ["commission", "below_floor", "agent_lapsed", "reinvestment"] as const;

export const listCommissionsQuerySchema = z
  .object({
    agentId: optionalString(z.string().uuid()),
    investorId: optionalString(z.string().uuid()),
    investmentId: optionalString(z.string().uuid()),
    status: optionalString(z.enum(COMMISSION_STATUSES)),
    dueNow: optionalString(z.enum(["true", "false"])).meta({
      description:
        "true = due now: accrued (not yet in a batch under decision; one already in the draft batch counts) and payable on or before today (UTC, the server's date). The admin dashboard's commission dueNow count is the size of this list. Only status accrued, or no status, may be given with it.",
    }),
    ...pagination,
  })
  .refine((q) => q.dueNow !== "true" || !q.status || q.status === "accrued", { message: "A commission due now is always accrued: leave the status out or choose accrued", path: ["status"] });
export type ListCommissionsQueryInput = z.infer<typeof listCommissionsQuerySchema>;

export const listAssessmentsQuerySchema = z.object({
  agentId: optionalString(z.string().uuid()),
  investorId: optionalString(z.string().uuid()),
  investmentId: optionalString(z.string().uuid()),
  outcome: optionalString(z.enum(OUTCOMES)),
  ...pagination,
});
export type ListAssessmentsQueryInput = z.infer<typeof listAssessmentsQuerySchema>;

export const listBatchesQuerySchema = z.object({ status: optionalString(z.enum(BATCH_STATUSES)), ...pagination });
export type ListBatchesQueryInput = z.infer<typeof listBatchesQuerySchema>;

export const listPaymentsQuerySchema = z.object({
  status: optionalString(z.enum(PAYMENT_STATUSES)),
  heldReason: optionalString(z.enum(HOLD_REASONS)),
  agentId: optionalString(z.string().uuid()),
  batchId: optionalString(z.string().uuid()),
  needsAttention: optionalString(z.enum(["true", "false"])).meta({ description: "true = a payment that failed, or that the bank returned and nobody has released." }),
  ...pagination,
});
export type ListPaymentsQueryInput = z.infer<typeof listPaymentsQuerySchema>;

export const listDebtsQuerySchema = z.object({ agentId: optionalString(z.string().uuid()), status: optionalString(z.enum(["open", "recovered", "written_off"])), ...pagination });
export type ListDebtsQueryInput = z.infer<typeof listDebtsQuerySchema>;

// --- actions ---

export const raiseBatchSchema = z.strictObject({ remarks: optionalString(z.string().trim().max(1000)) });
export type RaiseBatchInput = z.infer<typeof raiseBatchSchema>;

const note = z.string().trim().min(5, "Say why (at least a few words)").max(1000);
export const holdPaymentSchema = z.strictObject({
  agentReason: z.enum(INVESTOR_HOLD_REASONS).meta({
    description: `What the agent is told about this hold, picked from the same fixed list investors get. ${INVESTOR_HOLD_REASONS.map((r) => `${r} = "${investorHoldText(r)}"`).join("; ")}. The note is for staff only and is never shown to the agent.`,
  }),
  note,
});
export type HoldPaymentInput = z.infer<typeof holdPaymentSchema>;
export const releasePaymentSchema = z.strictObject({ note });
export const requeuePaymentSchema = z.strictObject({ note });
export const writeOffDebtSchema = z.strictObject({ reason: note });
export type NoteInput = z.infer<typeof releasePaymentSchema>;
export type WriteOffInput = z.infer<typeof writeOffDebtSchema>;

// --- response shapes (openapi) ---

export const tierEntity = z.object({ id: z.string().uuid(), minAmount: z.string(), maxAmount: z.string().nullable(), rate: z.string() });

export const commissionEntity = z.object({
  id: z.string().uuid(),
  agent: z.object({ id: z.string().uuid(), code: z.string(), name: z.string().nullable() }),
  investor: z.object({ id: z.string().uuid(), name: z.string() }),
  investment: z.object({ id: z.string().uuid(), internalRef: z.string() }),
  status: z.enum(COMMISSION_STATUSES),
  rate: z.string().meta({ description: "The percentage of the tier the investor's running total under the agent reached, frozen when the commission was recorded." }),
  baseAmount: z.string().meta({ description: "The capital the commission is a percentage of: this investment's alone." }),
  amount: z.string(),
  tier: z.object({ id: z.string().uuid().nullable(), minAmount: z.string(), maxAmount: z.string().nullable() }),
  payableFrom: z.string(),
  clawbackUntil: z.string(),
  paymentId: z.string().uuid().nullable(),
  paidAt: z.string().datetime().nullable(),
  clawedBackAt: z.string().datetime().nullable(),
  clawbackReason: z.string().nullable(),
  createdAt: z.string().datetime(),
});

export const assessmentEntity = z.object({
  id: z.string().uuid(),
  investmentId: z.string().uuid(),
  agentId: z.string().uuid(),
  investorId: z.string().uuid(),
  outcome: z.enum(OUTCOMES),
  baseAmount: z.string(),
  countsTowardTotal: z.boolean(),
  runningTotalBefore: z.string(),
  runningTotalAfter: z.string(),
  floorAmount: z.string(),
  rules: z.record(z.string(), z.unknown()).meta({ description: "How the outcome was reached: the floor, the tier, the clawback and payable dates, and the reason when no commission was due." }),
  assessedAt: z.string().datetime(),
});

export const batchEntity = z.object({
  id: z.string().uuid(),
  reference: z.string(),
  status: z.enum(BATCH_STATUSES),
  asOfDate: z.string(),
  minimumPayment: z.string(),
  payments: z.number().int(),
  heldPayments: z.number().int(),
  commissionTotal: z.string(),
  netTotal: z.string(),
  approvalRequestId: z.string().uuid().nullable(),
  raisedBy: actorEntity.nullable(),
  raisedAt: z.string().datetime().nullable(),
  decidedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

export const paymentEntity = z.object({
  id: z.string().uuid(),
  batchId: z.string().uuid(),
  batchReference: z.string(),
  agent: z.object({ id: z.string().uuid(), code: z.string(), name: z.string().nullable() }),
  status: z.enum(PAYMENT_STATUSES),
  commissionAmount: z.string(),
  offsetAmount: z.string().meta({ description: "Taken off for commission the agent was already paid and that was then taken back." }),
  grossAmount: z.string(),
  taxWithheld: z.string(),
  netAmount: z.string(),
  heldReason: z.enum(HOLD_REASONS).nullable(),
  heldNote: z.string().nullable(),
  agentReason: z.enum(INVESTOR_HOLD_REASONS).nullable().meta({ description: "The reason the agent was given when an administrator held this payment; null for a hold the system placed." }),
  agentMessage: z.string().nullable().meta({ description: "The exact text the agent sees for it." }),
  heldBy: actorEntity.nullable(),
  destination: z.object({ holder: z.string(), bankName: z.string().nullable(), bankCountry: z.string().nullable(), accountReference: z.string().nullable(), detailsChangedAt: z.string().datetime().nullable() }).nullable(),
  commissionCount: z.number().int(),
  paymentTransactionId: z.string().uuid().nullable(),
  paymentChannel: z.enum(["airwallex", "manual"]).nullable().meta({ description: "How the payment is made once it is approved: through the bank network, or paid by hand and recorded (payments/manualPaid.ts). Null before it is approved." }),
  manual: manualPaymentViewSchema.nullable().meta({ description: "What was recorded when it was paid by hand; null until then." }),
  ...switchOptionsFields,
  paidDate: z.string().nullable(),
  createdAt: z.string().datetime(),
});

export const debtEntity = z.object({
  id: z.string().uuid(),
  agent: z.object({ id: z.string().uuid(), code: z.string(), name: z.string().nullable() }),
  commissionId: z.string().uuid(),
  amount: z.string(),
  recoveredAmount: z.string(),
  outstanding: z.string(),
  status: z.enum(["open", "recovered", "written_off"]),
  reason: z.string(),
  writtenOffBy: actorEntity.nullable(),
  writtenOffReason: z.string().nullable(),
  createdAt: z.string().datetime(),
});

export const commissionSettingsEntity = z.object({
  floorAmount: z.string(),
  payableAfterDays: z.number().int(),
  clawbackPeriodMonths: z.number().int(),
  minimumPayment: z.string(),
  holdPaymentWhileLapsed: z.boolean(),
  taxWithholdingPct: z.string(),
  capability: z.object({ minInvestors: z.number().int().nullable(), minClearedCapital: z.string().nullable(), reviewMonths: z.number().int().nullable() }),
  licenceAlertDays: z.number().int(),
  isDefault: z.record(z.string(), z.boolean()),
  updatedAt: z.string().datetime().nullable(),
  updatedBy: actorEntity.nullable(),
});
