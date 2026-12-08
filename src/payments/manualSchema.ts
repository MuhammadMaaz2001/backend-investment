import { z } from "zod";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { MANUAL_BULK_MAX_ITEMS } from "./manualPaid";
import { approvalRequestResponseSchema } from "../approvals/schema";
import { BRAND } from "../config/brand";

// Request and response shapes for money moving by hand (payments/manualPaid.ts, manualPayIn.ts, channel.ts, channelSwitch.ts, manualQueue.ts).

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-11-17.")
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`)) && new Date(`${v}T00:00:00.000Z`).toISOString().startsWith(v), "That is not a real date.")
  .meta({ description: "A calendar day, YYYY-MM-DD." });
const money = z.string().regex(/^\d+(\.\d{1,2})?$/, "Use an amount like 50000.00.").meta({ description: "USD, at most two decimal places." });
const bankReference = optionalString(z.string().trim().max(100)).meta({ description: "The reference on the bank statement, if there is one." });
const note = optionalString(z.string().trim().max(1000)).meta({ description: "Internal. Shown to the administrator who confirms it; never in an investor or agent response, an email, a notification or the audit log." });

export const RAILS_ENUM = z.enum(["airwallex", "manual"]);
export const MANUAL_KINDS_ENUM = z.enum(["refund", "payout", "withdrawal", "commission"]);

export const paymentIdParamSchema = z.object({ paymentId: z.string().uuid() });
export const investmentIdParamSchema = z.object({ id: z.string().uuid() });

// ---------- settings

export const outboundRailSettingsSchema = z.object({
  airwallexConnected: z.boolean().meta({ description: "False on a deployment with no Airwallex at all: everything is paid and recorded by hand." }),
  webhooksEnabled: z.boolean(),
  outboundRail: z.object({
    configured: RAILS_ENUM.meta({ description: "What the super admin chose ('airwallex' until somebody does)." }),
    effective: RAILS_ENUM.meta({ description: "What a payment created now gets. Always 'manual' when Airwallex is not connected." }),
    isDefault: z.boolean(),
    lockedReason: z.string().nullable().meta({ description: "Why the rail cannot be set to Airwallex, in words; null when it can." }),
  }),
  sendingEnabled: z.boolean().meta({ description: "The payout kill switch: it stops only the automatic sender. Recording a payment paid by hand is never blocked by it." }),
  updatedAt: z.string().nullable(),
  updatedBy: actorEntity.nullable(),
});

export const setOutboundRailSchema = z.object({
  rail: RAILS_ENUM,
  reason: z.string().trim().min(3, "Say why.").max(500),
});

// ---------- pay-in

export const manualPaymentBodySchema = z.object({
  amount: money,
  receivedOn: isoDate,
  receivingAccount: z.string().trim().min(1).max(200).meta({ description: "Where the money arrived. Free text; the options endpoint lists the investment's own receiving accounts to pick from." }),
  bankReference,
  note,
});

const issue = z.object({ code: z.string(), message: z.string() });

export const manualPaymentOptionsQuerySchema = z.object({ amount: optionalString(money) });

export const manualPaymentOptionsResponseSchema = z.object({
  receivingAccounts: z.array(z.object({ key: z.string(), label: z.string().meta({ description: "Bank, account holder and the last four characters of the number; never the whole number." }) })),
  blockers: z.array(issue).meta({ description: "Reasons a record cannot be raised now. OPEN_AIRWALLEX_RECONCILIATION: a deposit that arrived through the bank network is waiting to be matched to this investment." }),
  warnings: z.array(issue).meta({ description: "Things to look at that do not stop a record (AIRWALLEX_DEPOSIT_SAME_AMOUNT)." }),
  canRaise: z.boolean(),
});

// ---------- pay-out

const paidItemFields = {
  paidOn: isoDate,
  sendingAccount: z.string().trim().min(1).max(200).meta({ description: "The company bank account the money was sent from. Free text; recently used ones are suggested by GET /admin/payments/manual-accounts." }),
  bankReference,
  fee: optionalString(money).meta({ description: `A bank fee ${BRAND.company} bore, if any. Booked on its own, never taken from the recipient.` }),
  note,
};

export const manualPaidSingleBodySchema = z.object(paidItemFields);

export const manualPaidBulkBodySchema = z.object({
  items: z
    .array(z.object({ paymentId: z.string().uuid(), ...paidItemFields }))
    .min(1)
    .max(MANUAL_BULK_MAX_ITEMS)
    .meta({ description: `One kind of payment per request. Payout and commission payments may be recorded together (each item keeps its own date, account, reference and fee); a refund or a withdrawal is recorded alone.` }),
});

export const manualReturnBodySchema = z.object({
  returnedOn: isoDate.meta({ description: "The day the money came back." }),
  bankReference,
  note,
});

export const channelSwitchBodySchema = z.object({ reason: optionalString(z.string().trim().max(500)) });

export const channelSwitchResponseSchema = z.object({
  paymentId: z.string().uuid(),
  channel: RAILS_ENUM,
  status: z.string(),
});

// ---------- the queue

export const manualQueueQuerySchema = z.object({
  kind: optionalString(MANUAL_KINDS_ENUM),
  state: optionalString(z.enum(["to_record", "awaiting_confirmation", "recorded", "returned"])),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const manualQueueItemSchema = z.object({
  paymentId: z.string().uuid(),
  kind: MANUAL_KINDS_ENUM,
  itemId: z.string().uuid().nullable().meta({ description: "The payout line, withdrawal, refund or commission payment." }),
  reference: z.string().nullable(),
  payee: z.string().nullable().meta({ description: "Who is to be paid, in words." }),
  amount: z.string(),
  currency: z.string(),
  channel: RAILS_ENUM,
  status: z.string().meta({ description: "The payment's own status: pending, failed, completed." }),
  state: z.enum(["to_record", "awaiting_confirmation", "recorded", "returned"]),
  pendingRequestId: z.string().uuid().nullable(),
  recorded: z
    .object({
      paidOn: z.string().nullable(),
      sendingAccount: z.string().nullable(),
      bankReference: z.string().nullable(),
      fee: z.string().nullable(),
    })
    .nullable(),
  canSwitchToAirwallex: z.boolean(),
  createdAt: z.string(),
});

export const manualQueueResponseSchema = z.object({
  items: z.array(manualQueueItemSchema),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
});

export const recentAccountsResponseSchema = z.object({
  sendingAccounts: z.array(z.string()).meta({ description: "Sending accounts used before, most recent first (suggestions only)." }),
  receivingAccounts: z.array(z.string()),
});

export const manualPaymentRaisedResponseSchema = approvalRequestResponseSchema.extend({
  warnings: z.array(issue).meta({ description: "Things the person recording it should know; none of them stopped it." }),
});

export const manualRecordRaisedResponseSchema = approvalRequestResponseSchema.extend({
  recordId: z.string().uuid().meta({ description: "The manual payment record this request is about." }),
});

export const revealedDestinationResponseSchema = z.object({
  paymentId: z.string().uuid(),
  kind: MANUAL_KINDS_ENUM,
  amount: z.string(),
  currency: z.string(),
  suggestedReference: z.string().meta({ description: "What to write in the transfer's reference field." }),
  destination: z.object({
    accountHolderName: z.string(),
    entityType: z.enum(["individual", "company"]),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    bankName: z.string(),
    bankCountry: z.string().meta({ description: "ISO 3166-1 alpha-2." }),
    swiftBic: z.string(),
    iban: z.string().nullable(),
    accountNumber: z.string().nullable(),
    routingNumber: z.string().nullable(),
    address: z.object({ street: z.string(), city: z.string(), state: z.string().nullable(), postcode: z.string().nullable(), country: z.string() }),
  }),
  revealedAt: z.string(),
  hideAfterSeconds: z.number().int().meta({ description: "Show it for this long, then hide it again. Never store or print it." }),
});

export type ManualQueueQuery = z.infer<typeof manualQueueQuerySchema>;
