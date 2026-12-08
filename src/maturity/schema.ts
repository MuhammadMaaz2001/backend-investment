import { z } from "zod";
import { PayoutFrequency } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { maturityKindSchema } from "./kind";

// Slice 5, the investor's side of maturity. An investor sees when their investment matures, whether it has been settled and the amount due
// (a single figure), and tells the company what they would like to happen to it. Nothing here names the buffer, an advance, a deduction or
// a reason: tests/returns/investor-visibility.test.ts holds that.

const payoutFrequencyEnum = z.enum(Object.values(PayoutFrequency) as [PayoutFrequency, ...PayoutFrequency[]]);
const moneyAmount = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount")
  .refine((v) => parseFloat(v) > 0, "Must be greater than 0");

export const MATURITY_NOTE_MAX = 1000;

export const maturityInvestmentParamsSchema = z.object({ id: z.string().uuid() });

export const maturityRequestSchema = z
  .strictObject({
    option: z.enum(["withdraw", "reinvest", "partial"]).meta({
      description: "withdraw = take everything out; reinvest = put all of it into a new investment; partial = reinvest an amount and withdraw the rest. Nothing happens until an administrator has spoken with you and confirmed the terms.",
    }),
    reinvest: z
      .strictObject({
        packageId: z.string().uuid().meta({ description: "Any published package." }),
        amount: moneyAmount.optional().meta({ description: "Only for `partial`: the amount to reinvest, at least $50,000 (or the package's own minimum if higher), and less than everything." }),
        chosenTenureYears: z.number().int().min(1).max(5).optional().meta({ description: "Only for the Multi-Asset Fund: 1 to 5 years." }),
        payoutFrequency: payoutFrequencyEnum,
      })
      .optional()
      .meta({ description: "Required for `reinvest` and `partial`, and refused for `withdraw`." }),
    note: optionalString(z.string().trim().min(1).max(MATURITY_NOTE_MAX)).meta({ description: "Anything you want us to know. Optional." }),
  })
  .meta({ id: "MaturityRequestInput" });
export type MaturityRequestInput = z.infer<typeof maturityRequestSchema>;

const requestEntity = z
  .object({
    id: z.string().uuid(),
    status: z.enum(["requested", "plan_confirmed", "reinvestment_committed", "completed", "declined", "cancelled"]).meta({
      description: "requested = waiting for us to be in touch; plan_confirmed = the terms are agreed, continue to sign; reinvestment_committed = your new agreement is under way; completed = done; declined = we could not proceed (we will have been in touch); cancelled = you withdrew it.",
    }),
    option: z.enum(["withdraw", "reinvest", "partial"]),
    package: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
    reinvestAmount: z.string().nullable().meta({ description: "USD, for a partial reinvestment." }),
    chosenTenureYears: z.number().int().nullable(),
    payoutFrequency: payoutFrequencyEnum.nullable(),
    note: z.string().nullable(),
    plan: z
      .object({
        package: z.object({ id: z.string().uuid(), name: z.string() }),
        amount: z.string().meta({ description: "USD: what will be reinvested." }),
        chosenTenureYears: z.number().int().nullable(),
        payoutFrequency: payoutFrequencyEnum,
      })
      .nullable()
      .meta({ description: "The terms we have agreed with you, once confirmed. Start the new investment from them." }),
    reinvestmentInvestmentId: z.string().uuid().nullable().meta({ description: "The new investment, once you have started it: continue and sign its agreement as for any investment." }),
    createdAt: z.string(),
  })
  .meta({ id: "MaturityRequest" });

export const ownMaturityEntity = z
  .object({
    investmentId: z.string().uuid(),
    internalRef: z.string(),
    packageName: z.string(),
    state: z.enum(["running", "notice_sent", "matured", "exit_approved", "settled", "closed"]).meta({
      description: "running = before we have sent your maturity notice; notice_sent = we have; matured = the maturity date has passed and we are settling it; exit_approved = your early exit is approved: `amountDue` is what you will receive and `releasedAfter` the date after which it is released; settled = the amount due below is ready to withdraw or reinvest; closed = everything has been paid out or reinvested.",
    }),
    maturityKind: maturityKindSchema.nullable(),
    releasedAfter: z.string().nullable().meta({ description: "Only in state exit_approved: the amount due is released after this date (YYYY-MM-DD; the end date of the profit period it waits for, normally a quarter end), or soon, if null." }),
    maturityDate: z.string(),
    noticeSentAt: z.string().nullable(),
    amountDue: z.string().nullable().meta({ description: "USD. The amount of your principal that is yours to withdraw or reinvest. Null until the investment has been settled." }),
    amountDueIsEstimate: z.boolean().meta({ description: "True only in state exit_approved while the last profit period is still to come: `amountDue` is then a good estimate that can still change before it is released. False once it is final (and when there is no amount yet)." }),
    canRequest: z.boolean().meta({ description: "Whether you can ask us what to do with it now." }),
    minimumReinvestment: z.string().meta({ description: "The least you can reinvest, USD; a package may ask for more." }),
    request: requestEntity.nullable().meta({ description: "Your latest request, or null." }),
    withdrawal: z
      .object({
        state: z.enum(["being_prepared", "on_its_way", "paid"]).meta({ description: "being_prepared = we are arranging it (this also covers a short delay we are looking into); on_its_way = sent to your bank; paid = delivered." }),
        amount: z.string().meta({ description: "USD." }),
        holdMessage: z.string().nullable().meta({ description: "Plain text when we have paused this withdrawal and chose to tell you why; null otherwise. It is the whole message: there is nothing more to show." }),
      })
      .nullable()
      .meta({ description: "Your withdrawal of this investment's principal, once we have raised one; null before." }),
  })
  .meta({ id: "OwnMaturity" });
export const ownMaturityResponseSchema = z.object({ maturity: ownMaturityEntity });
export const maturityRequestResponseSchema = z.object({
  request: requestEntity,
  alreadyOpen: z.boolean().meta({ description: "True when you already had an open request: nothing new was made and it is returned." }),
});
export const cancelMaturityRequestResponseSchema = z.object({ request: requestEntity });

export const commitReinvestmentSchema = z.strictObject({
  disclaimerAccepted: z.boolean().meta({ description: "The package's disclaimer, accepted as for any investment." }),
  professionalDeclarationAccepted: z.boolean(),
});
export type CommitReinvestmentInput = z.infer<typeof commitReinvestmentSchema>;
export const maturityRequestIdParamsSchema = z.object({ id: z.string().uuid() });

// ---------- early exit ----------

export const EARLY_EXIT_MESSAGE_MAX = 5000;

export const earlyExitRequestSchema = z
  .strictObject({
    message: z.string().trim().min(1, "Write your request").max(EARLY_EXIT_MESSAGE_MAX).meta({
      description: "Your written request to withdraw or redeem your capital before the end of its lock-in period (Clause 12 of your agreement). The company may approve, reject, defer or attach conditions to it, and may apply costs and deductions if it approves.",
    }),
  })
  .meta({ id: "EarlyExitRequestInput" });
export type EarlyExitRequestInput = z.infer<typeof earlyExitRequestSchema>;

export const ownEarlyExitEntity = z
  .object({
    id: z.string().uuid(),
    status: z.enum(["requested", "under_review", "deferred", "conditions_attached", "approved", "rejected", "settled", "cancelled"]).meta({
      description: "requested / under_review = with us; deferred = not now (see `deferredUntil` and our note); conditions_attached = we would agree on the conditions in `conditions`; approved = agreed, we are working out the final amount; rejected = see our note; settled = the amount due is ready (see your investment); cancelled = you withdrew it.",
    }),
    message: z.string(),
    decisionNote: z.string().nullable().meta({ description: "Our answer, written for you. Plain text: escape it when showing it." }),
    conditions: z.string().nullable().meta({ description: "Plain text: escape it when showing it." }),
    deferredUntil: z.string().nullable(),
    decidedAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: "OwnEarlyExit" });
export const ownEarlyExitResponseSchema = z.object({ request: ownEarlyExitEntity.nullable().meta({ description: "Your latest early exit request, or null." }) });
export const requestEarlyExitResponseSchema = z.object({ request: ownEarlyExitEntity, alreadyOpen: z.boolean().meta({ description: "True when you already had an open request: nothing new was made and it is returned." }) });
export const cancelEarlyExitResponseSchema = z.object({ request: ownEarlyExitEntity });
