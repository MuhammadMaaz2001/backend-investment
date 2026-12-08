import { z } from "zod";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { manualPaymentViewSchema, switchOptionsFields } from "../payments/manualView";
import { RefundSource, RefundStatus } from "../generated/prisma/client";
import { rfidFilterSchema } from "../investors/rfidFormat";
import { countrySchema, ibanSchema, routingNumberSchema, swiftBicSchema } from "../lib/bankFields";
import { BRAND } from "../config/brand";

// ==========================================================
// Refunds (Slice 3, 6.8a) — see CLAUDE.md's refunds entry for the whole design. A refund is raised
// against ONE source: a deposit held in suspense (a reconciliation) or an investment that was
// funded but not yet activated, or the excess of an overpayment on an activated one. Raising it
// creates an approval request; nothing is sent until an admin or super admin who is not the
// requester approves it.
// ==========================================================

const refundSourceEnum = z.enum(Object.values(RefundSource) as [RefundSource, ...RefundSource[]]);
const refundStatusEnum = z.enum(Object.values(RefundStatus) as [RefundStatus, ...RefundStatus[]]);

// Airwallex needs a structured postal address for whoever receives a transfer. An investor's refund
// reads it from their own payout account (investors/bank). Only a refund to the SENDER of an
// unidentified deposit has no account on file, so the person raising it supplies the address (and the
// account) — postcode is optional only because some countries have none.
export const refundAddressSchema = z.strictObject({
  street: z.string().trim().min(1).max(200),
  city: z.string().trim().min(1).max(100),
  state: optionalString(z.string().trim().min(1).max(100)),
  postcode: optionalString(z.string().trim().min(1).max(20)),
  country: countrySchema.meta({ description: "ISO 3166-1 alpha-2, e.g. GB (not UK)." }),
});

// Used ONLY when the deposit cannot be tied to an investor: there is then no account on file, so
// the person raising the refund supplies where it goes (obtained from the sender, out of band).
// The account holder's name must match the name on the incoming payment — see refunds/service.ts.
// An individual's name is entered as two fields (never one string split by guess), a company's as its registered
// name — the same split as an investor's own payout account (investors/bank).
export const refundBankAccountSchema = z
  .strictObject({
    entityType: z.enum(["individual", "company"]),
    firstName: optionalString(z.string().trim().min(1).max(50)).meta({ description: "An individual's first name (Airwallex allows up to 50 characters). Required for entityType individual; refused for a company." }),
    lastName: optionalString(z.string().trim().min(1).max(50)).meta({ description: "An individual's last name (up to 50 characters). Required for entityType individual; refused for a company." }),
    accountHolderName: optionalString(z.string().trim().min(1).max(200)).meta({ description: "A company's registered name. Required for entityType company; refused for an individual (send firstName and lastName, and the full name is worked out from them)." }),
    bankName: z.string().trim().min(1).max(200),
    bankCountry: countrySchema,
    iban: optionalString(ibanSchema),
    accountNumber: optionalString(z.string().trim().min(1).max(64)),
    swiftBic: swiftBicSchema,
    routingNumber: optionalString(routingNumberSchema).meta({ description: "A US ABA routing number; only used for a US bank." }),
  })
  .refine((d) => !!(d.iban || d.accountNumber), { message: "Provide either an IBAN or an account number", path: ["iban"] })
  .superRefine((d, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (d.entityType === "individual") {
      if (!d.firstName) fail("firstName", "The account holder's first name is required.");
      if (!d.lastName) fail("lastName", "The account holder's last name is required.");
      if (d.accountHolderName) fail("accountHolderName", "For an individual, send the first and last name as separate fields instead of one name.");
    } else {
      if (!d.accountHolderName) fail("accountHolderName", "The company's registered name is required.");
      if (d.firstName || d.lastName) fail(d.firstName ? "firstName" : "lastName", "A company's account is held in its registered name — send accountHolderName, not a first and last name.");
    }
  });

export const createRefundSchema = z.strictObject({
  sourceType: refundSourceEnum,
  sourceId: z.string().uuid().meta({ description: "The reconciliation's id for sourceType reconciliation; the investment's id for investment (refund its whole funded payment) and for overpayment (refund only the excess it was overpaid by, which the preview shows)." }),
  reason: z.string().trim().min(3).max(500).meta({ description: "Why the money is being returned. Shown to the approver and kept on the record." }),
  beneficiaryAddress: refundAddressSchema.optional().meta({
    description: "Required with bankAccount (a deposit no investor could be identified for); refused otherwise — an investor's refund uses the address on their own payout account.",
  }),
  bankAccount: refundBankAccountSchema.optional().meta({
    description:
      "Required when the deposit cannot be tied to an investor (the preview says so); refused otherwise — an investor's refund always goes to their own account on file.",
  }),
});
export type CreateRefundInput = z.infer<typeof createRefundSchema>;

export const previewRefundQuerySchema = z.object({
  sourceType: refundSourceEnum,
  sourceId: z.string().uuid(),
});
export type PreviewRefundQueryInput = z.infer<typeof previewRefundQuerySchema>;

export const listRefundsQuerySchema = z.object({
  status: optionalString(refundStatusEnum),
  sourceType: optionalString(refundSourceEnum),
  investmentId: optionalString(z.string().uuid()),
  reconciliationId: optionalString(z.string().uuid()),
  rfid: optionalString(rfidFilterSchema),
  // "true" = refunds a person has to deal with: failed ones, and returned ones (the bank sent the money back)
  // that have no newer refund for the same deposit, investment or excess in force. Narrows the other filters
  // further. The admin dashboard's "refunds failed or returned" links here.
  needsAttention: optionalString(z.literal("true")),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListRefundsQueryInput = z.infer<typeof listRefundsQuerySchema>;

export const refundIdParamSchema = z.object({ id: z.string().uuid() });

export const cancelRefundSchema = z.strictObject({
  reason: z.string().trim().min(3).max(500),
});
export type CancelRefundInput = z.infer<typeof cancelRefundSchema>;

// ---------- Response shapes ----------

export const bankDetailsChangeEntity = z
  .object({
    changedAt: z.string().nullable().meta({ description: "When the investor's bank details last changed, as they were when the refund was raised. Null when it was not recorded." }),
    daysAgo: z.number().int().nullable(),
    changedAfterRaised: z.boolean().meta({ description: "True when the investor changed their details again after the refund was raised. The refund still goes to the details it was raised with." }),
    note: z.string().meta({ description: "One plain sentence for the approver, ready to show." }),
  })
  .meta({ id: "BankDetailsChange" });

export const refundDestinationEntity = z.object({
  source: z.enum(["investor_account", "admin_supplied"]).meta({
    description: "investor_account: the investor's own payout account on file, frozen when the refund was raised. admin_supplied: given by the person who raised it (a deposit no investor could be identified for).",
  }),
  entityType: z.enum(["individual", "company"]),
  accountHolderName: z.string(),
  bankName: z.string(),
  bankCountry: z.string(),
  accountReference: z.string().meta({ description: "The IBAN or account number, masked to its last four characters." }),
  fullAccount: z
    .object({ iban: z.string().nullable(), accountNumber: z.string().nullable(), routingNumber: z.string().nullable().meta({ description: "The clearing code, when one was typed." }) })
    .nullable()
    .meta({
      description:
        "The whole account number, IBAN and clearing code, so an approver can check an account an admin typed in. Present only on GET /admin/refunds/{id}, only when source is admin_supplied, and only for someone who can decide the refund's approval request (or the person who raised it); null otherwise, always null in lists and for an investor's own account.",
    }),
  swiftBic: z.string(),
  address: z.object({
    street: z.string(),
    city: z.string(),
    state: z.string().nullable(),
    postcode: z.string().nullable(),
    country: z.string(),
  }),
  payerName: z.string().nullable().meta({ description: "The sender's name on the incoming payment, when the bank gave one." }),
  payerNameMatchesAccountHolder: z.boolean().nullable().meta({
    description: "Whether the account holder's name matches the sender's name (ignoring case, punctuation and company suffixes). null when there was no sender name to compare. false is a warning for the approver — the money is going to someone other than the sender.",
  }),
});

const refundPaymentEntity = z.object({
  id: z.string().uuid(),
  ...switchOptionsFields,
  paymentChannel: z.enum(["airwallex", "manual"]).meta({ description: "How this payment is made: through the bank network, or paid by hand and recorded (payments/manualPaid.ts)." }),
  manual: manualPaymentViewSchema.nullable().meta({ description: "What was recorded when it was paid by hand; null until then." }),
  status: z.enum(["pending", "submitted", "completed", "failed"]).meta({
    description: "pending: not yet accepted by Airwallex (queued, or a send that could not be confirmed and is being retried). submitted: accepted, awaiting settlement. completed: settled. failed: needs a person.",
  }),
  airwallexTransferId: z.string().nullable(),
  bankFee: z.string().nullable().meta({ description: `The fee Airwallex charged ${BRAND.company} for sending it. Paid by ${BRAND.company}; never deducted from the refund.` }),
  attempts: z.number().int(),
  submittedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});

export const refundEntity = z.object({
  id: z.string().uuid(),
  status: refundStatusEnum,
  statusText: z.string().meta({ description: "One line describing where the refund is, ready to show." }),
  sourceType: refundSourceEnum,
  reconciliationId: z.string().uuid().nullable(),
  investmentId: z.string().uuid().nullable(),
  investmentRef: z.string().nullable(),
  investorId: z.string().uuid().nullable(),
  investorName: z.string().nullable(),
  investorRfid: z.string().nullable().meta({ description: "The investor's RFID (BX-RFID-xxxxxx); null until their first investment is activated, or when no investor is tied to the money." }),
  amount: z.string(),
  currency: z.string(),
  reason: z.string(),
  requestedBy: actorEntity,
  createdAt: z.string(),
  approvalRequestId: z.string().uuid().nullable(),
  approval: z
    .object({
      status: z.enum(["pending", "approved", "rejected", "withdrawn"]),
      decidedBy: actorEntity.nullable(),
      decidedAt: z.string().nullable(),
    })
    .nullable(),
  destination: refundDestinationEntity,
  bankDetailsChange: bankDetailsChangeEntity.nullable().meta({ description: "Only for a refund to an investor's own account: when its details last changed, and whether they changed again after it was raised. Null for a refund to a sender's account." }),
  payment: refundPaymentEntity.nullable(),
  failure: z
    .object({
      reason: z.string().meta({ description: "Why it failed, written for an admin." }),
      at: z.string().nullable(),
    })
    .nullable()
    .meta({ description: "Set while the refund is failed, while a send that could not be confirmed is being retried (status stays queued), and when the bank returned it after reporting it delivered (status returned; the reason carries the bank's own words where it gave any)." }),
  actions: z.object({
    canRetry: z.boolean(),
    canCancel: z.boolean(),
  }),
});

export const refundResponseSchema = z.object({ refund: refundEntity });
export const raiseRefundResponseSchema = z.object({
  refund: refundEntity,
  approvalRequestId: z.string().uuid(),
});
export const listRefundsResponseSchema = z.object({
  refunds: z.array(refundEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const refundPreviewResponseSchema = z.object({
  sourceType: refundSourceEnum,
  sourceId: z.string().uuid(),
  canRaise: z.boolean(),
  blockedReason: z.string().nullable().meta({ description: "Why a refund cannot be raised right now, in words for an admin; null when it can." }),
  amount: z.string().nullable().meta({ description: "What would be refunded: the whole deposit, the investment's whole funded payment, or — for an overpayment — only its excess." }),
  currency: z.string().nullable(),
  investmentRef: z.string().nullable(),
  investor: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  payerName: z.string().nullable(),
  destination: z.object({
    mode: z.enum(["investor_account", "admin_supplied"]).meta({
      description: "investor_account: the refund goes to the investor's own account on file — send no bankAccount. admin_supplied: no investor is known — bankAccount is required and its holder name must match payerName.",
    }),
    investorAccount: z
      .object({
        accountHolderName: z.string(),
        entityType: z.enum(["individual", "company"]),
        bankName: z.string().nullable(),
        bankCountry: z.string().nullable(),
        accountReference: z.string().nullable(),
        swiftBic: z.string().nullable(),
        validationStatus: z.enum(["validated", "not_validated", "refused"]).meta({ description: "A refund can only be raised to details Airwallex has accepted (validated)." }),
        bankDetailsChange: bankDetailsChangeEntity.nullable(),
      })
      .nullable(),
    missing: z.array(z.string()).meta({ description: "What the investor's account on file still lacks; a refund cannot be raised until they add it." }),
  }),
});
