import { z } from "zod";
import { optionalString } from "../lib/zod";
import { PIPELINE_STAGES } from "./pipeline";
import { countrySchema } from "../lib/bankFields";
import { CommissionDebtStatus, CommissionEventType } from "../generated/prisma/enums";
import { BRAND } from "../config/brand";

// ==========================================================
// The agent portal's endpoints (/agent). An agent sees ONLY their own book and their own commission: for each investor, the NAME, COUNTRY and
// pipeline STAGE (with two outcome flags) and nothing else - no email, phone, RFID, KYC detail, document, bank detail, investment amount or
// return. tests/agents/agent-visibility.test.ts holds that against the real responses.
// ==========================================================

const pagination = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };
const COMMISSION_STATUSES = ["accrued", "pending_approval", "approved", "paid", "clawed_back"] as const;

export const idParamSchema = z.object({ id: z.string().uuid() });

export const listOwnInvestorsQuerySchema = z.object({ stage: optionalString(z.enum(PIPELINE_STAGES)), search: optionalString(z.string().trim().max(100)), ...pagination });
export type ListOwnInvestorsQueryInput = z.infer<typeof listOwnInvestorsQuerySchema>;

export const listOwnCommissionsQuerySchema = z.object({ status: optionalString(z.enum(COMMISSION_STATUSES)), investorId: optionalString(z.string().uuid()), ...pagination });
export type ListOwnCommissionsQueryInput = z.infer<typeof listOwnCommissionsQuerySchema>;

/** The statuses an agent's payment can be in (a cancelled one, left over from merging two, is never shown). */
export const OWN_PAYMENT_STATUSES = ["scheduled", "pending_approval", "approved", "held", "sent", "paid", "settled_by_offset", "failed", "returned"] as const;
export const listOwnPaymentsQuerySchema = z.object({ status: optionalString(z.enum(OWN_PAYMENT_STATUSES)), ...pagination });
export type ListOwnPaymentsQueryInput = z.infer<typeof listOwnPaymentsQuerySchema>;

export const createNoteSchema = z.strictObject({
  body: z.string().trim().min(1).max(2000),
  investorId: optionalString(z.string().uuid()).meta({ description: "One of your own investors, or leave out for a general note." }),
  remindOn: optionalString(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be a date such as 2027-03-31")),
});
export type CreateNoteInput = z.infer<typeof createNoteSchema>;

export const updateNoteSchema = z
  .strictObject({
    body: z.string().trim().min(1).max(2000),
    remindOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be a date such as 2027-03-31").nullable(),
    done: z.boolean(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, { message: "Send at least one of body, remindOn or done" });
export type UpdateNoteInput = z.infer<typeof updateNoteSchema>;

export const NOTE_DUE = ["overdue", "today", "upcoming"] as const;
export const listNotesQuerySchema = z.object({
  investorId: optionalString(z.string().uuid()),
  open: optionalString(z.enum(["true", "false"])).meta({ description: "true = not done yet." }),
  due: optionalString(z.enum(NOTE_DUE)).meta({ description: "Open notes only, by their reminder date against today in UTC: overdue = before today, today, upcoming = after today. A note without a reminder is never due." }),
  sort: optionalString(z.enum(["createdAt", "remindOn"])).meta({ description: "createdAt (default) = newest first; remindOn = soonest reminder first, notes without one last." }),
  ...pagination,
});
export type ListNotesQueryInput = z.infer<typeof listNotesQuerySchema>;

export const bankRequirementsQuerySchema = z.object({ country: countrySchema });

// --- response shapes ---

const stageEntity = z.enum(PIPELINE_STAGES);

export const ownInvestorEntity = z
  .object({
    id: z.string().uuid().meta({ description: "An opaque id for this investor, valid only in your own book." }),
    name: z.string(),
    country: z.string().nullable().meta({ description: "ISO 3166-1 alpha-2; null where the investor has not said." }),
    stage: stageEntity,
    flags: z.object({ kycRejected: z.boolean(), accountClosed: z.boolean() }),
    linkedSince: z.string().datetime().nullable(),
  })
  .meta({ id: "AgentOwnInvestor", description: "The only things an agent sees of an investor: name, country and pipeline stage, with two outcome flags." });

export const ownCommissionEntity = z
  .object({
    id: z.string().uuid(),
    investor: z.object({ id: z.string().uuid(), name: z.string() }),
    investmentRef: z.string(),
    status: z.enum(COMMISSION_STATUSES).meta({ description: "accrued = recorded; pending_approval = in a batch waiting for approval; approved = approved and being paid; paid; clawed_back = taken back (see clawbackReason)." }),
    amount: z.string(),
    payableFrom: z.string(),
    paidAt: z.string().datetime().nullable(),
    clawedBackAt: z.string().datetime().nullable(),
    clawbackReason: z.string().nullable(),
    createdAt: z.string().datetime(),
  })
  .meta({ id: "AgentOwnCommission" });

export const ownNoteEntity = z.object({
  id: z.string().uuid(),
  body: z.string(),
  investor: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  remindOn: z.string().nullable(),
  doneAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

export const commissionHistoryEntity = z.object({ type: z.enum(Object.values(CommissionEventType) as [CommissionEventType, ...CommissionEventType[]]), at: z.string().datetime() });

export const ownDebtEntity = z.object({
  id: z.string().uuid(),
  investmentRef: z.string(),
  amount: z.string(),
  recoveredAmount: z.string(),
  outstanding: z.string(),
  status: z.enum(Object.values(CommissionDebtStatus) as [CommissionDebtStatus, ...CommissionDebtStatus[]]).meta({ description: `open = still being deducted from later payments; recovered = fully deducted; written_off = ${BRAND.company} cancelled what was left.` }),
  reason: z.string(),
  createdAt: z.string().datetime(),
});

export const ownProfileEntity = z.object({
  id: z.string().uuid(),
  code: z.string(),
  name: z.string().nullable(),
  email: z.string(),
  licence: z.object({ expiresOn: z.string().nullable(), daysToExpiry: z.number().int().nullable(), expired: z.boolean() }),
  lapse: z.object({ since: z.string().datetime(), reason: z.string(), message: z.string() }).nullable(),
  capability: z
    .object({
      periodStartedOn: z.string(),
      periodEndsOn: z.string(),
      targetInvestors: z.number().int().nullable(),
      eligibleInvestors: z.number().int(),
    })
    .nullable()
    .meta({ description: "The current review period and the investors brought in during it, against the board's investor target (null when it set none); null until targets and a review period exist." }),
});

export const ownDashboardEntity = z.object({
  investors: z.number().int(),
  pipeline: z.object(Object.fromEntries(PIPELINE_STAGES.map((s) => [s, z.number().int()])) as Record<(typeof PIPELINE_STAGES)[number], z.ZodNumber>),
  commission: z.object({ accrued: z.string(), pendingApproval: z.string(), approved: z.string(), paid: z.string(), clawedBack: z.string() }),
  owedBack: z.string(),
});

export const ownPaymentEntity = z
  .object({
    id: z.string().uuid(),
    batchReference: z.string(),
    status: z.enum(OWN_PAYMENT_STATUSES).meta({
      description:
        `scheduled = in the next batch, not yet raised; pending_approval = waiting for approval; approved = approved, about to be sent; held = held (see holdMessage); sent = on its way to your bank; paid = delivered; settled_by_offset = all of it went to what you owed back, nothing was sent; failed = the transfer failed and will be retried by ${BRAND.company}; returned = your bank sent it back.`,
    }),
    paidDate: z.string().nullable().meta({ description: "The day it was paid (or settled against what you owed back); null until then." }),
    commissionAmount: z.string().meta({ description: "The commissions this payment covers." }),
    offsetAmount: z.string().meta({ description: "Taken off for commission you were already paid that was then taken back." }),
    grossAmount: z.string(),
    taxWithheld: z.string(),
    netAmount: z.string().meta({ description: "What is paid to your bank." }),
    holdMessage: z.string().nullable().meta({ description: `When ${BRAND.company} held the payment: the reason, in plain words. Null otherwise, and for a hold that clears by itself (for example while your bank details are being checked).` }),
    commissions: z.array(z.object({ id: z.string().uuid(), investmentRef: z.string(), investorName: z.string() })),
    createdAt: z.string().datetime(),
  })
  .meta({ id: "AgentOwnPayment" });
