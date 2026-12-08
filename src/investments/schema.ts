import { z } from "zod";
import { maturityKindSchema } from "../maturity/kind";
import { maturityOutcomeSchema } from "../maturity/outcome";
import { InvestmentStatus, PayoutFrequency } from "../generated/prisma/client";
import { BRAND } from "../config/brand";

const payoutFrequencyEnum = z.enum(Object.values(PayoutFrequency) as [PayoutFrequency, ...PayoutFrequency[]]);
const investmentStatusEnum = z.enum(Object.values(InvestmentStatus) as [InvestmentStatus, ...InvestmentStatus[]]);

// Same shape as packages/schema.ts's moneyDecimalString — kept as its own copy rather than a
// shared import, since the two modules' money fields have no other coupling and importing one
// zod primitive across modules for this alone isn't worth the dependency.
const moneyDecimalString = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount")
  .refine((v) => parseFloat(v) > 0, "Must be greater than 0");

export const investmentIdParamSchema = z.object({ id: z.string().uuid() });

// Slice 3, 6.9 — local/manual testing only. Originally stood in for the Airwallex webhook
// before it existed; the real webhook (payments/, 6.7) is now the real path — this route is
// kept for testing without a live webhook/ngrok tunnel. Not part of the public OpenAPI contract
// (see CLAUDE.md's payments-webhook entry) — deliberately excluded from openapi/document.ts.
export const recordFundsReceivedDevSchema = z.object({
  amountReceived: moneyDecimalString,
});
export type RecordFundsReceivedDevInput = z.infer<typeof recordFundsReceivedDevSchema>;

// 6.3 commit. chosenTenureYears is validated for SHAPE only here (1-5, when present) — whether
// it's required (dynamic package) or forbidden (fixed package) depends on the package's own
// isDynamic, which this schema has no way to see; that's a service-layer check against the
// resolved package. Same reasoning for payoutFrequency: the enum shape is checked here, but
// whether that specific value is one of THIS package's computed options is a service-layer
// check (packages/service.ts's getPackagePayoutOptions).
export const commitInvestmentSchema = z.object({
  packageId: z.string().uuid(),
  principal: moneyDecimalString,
  payoutFrequency: payoutFrequencyEnum,
  chosenTenureYears: z.number().int().min(1).max(5).optional(),
  professionalDeclarationAccepted: z.boolean(),
  disclaimerAccepted: z.boolean(),
  // Pooling (pools/): only for an amount under the package's minimum. `poolingDisclaimerVersion` is the version of the text the investor was
  // shown (GET /investments/pooling-disclaimer); a stale one is refused so what was shown is what was accepted.
  poolingAccepted: z.boolean().optional(),
  poolingDisclaimerVersion: z.number().int().min(0).optional(),
});
export type CommitInvestmentInput = z.infer<typeof commitInvestmentSchema>;

// Everything editable on a draft, before signing — principal/payoutFrequency/chosenTenureYears
// only (see CLAUDE.md's invest-flow-data / commit entries). Declaration/disclaimer acceptance
// are one-time events recorded at commit, not fields this endpoint revisits.
export const updateDraftInvestmentSchema = z
  .object({
    principal: moneyDecimalString.optional(),
    payoutFrequency: payoutFrequencyEnum.optional(),
    chosenTenureYears: z.number().int().min(1).max(5).optional(),
    // See commitInvestmentSchema. `false` withdraws the consent (an amount under the minimum then needs it again).
    poolingAccepted: z.boolean().optional(),
    poolingDisclaimerVersion: z.number().int().min(0).optional(),
  })
  .refine((d) => d.principal !== undefined || d.payoutFrequency !== undefined || d.chosenTenureYears !== undefined || d.poolingAccepted !== undefined, {
    message: "Provide at least one field to update",
  });
export type UpdateDraftInvestmentInput = z.infer<typeof updateDraftInvestmentSchema>;

// Response shapes
const investmentPackageSummaryEntity = z.object({
  id: z.string().uuid(),
  name: z.string(),
  isDynamic: z.boolean(),
  tenureYears: z.number().int().nullable(),
});

// What was printed on the signed agreement — see investments/service.ts's AgreementPartySnapshot.
export const agreementPartySnapshotEntity = z.object({
  // The party details printed on the agreement, including any the investor corrected while
  // signing. Absent on an agreement signed before these were recorded (identity, next of kin and
  // bank account below are always present) — the signed PDF is the record for those.
  partyType: z.enum(["individual", "business"]).optional(),
  fullName: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  nationalityOrJurisdiction: z.string().nullable().optional(),
  primaryIdentityNumber: z.string().nullable().optional(),
  taxId: z.string().nullable().optional(),
  address: z.string().nullable().optional(),
  identityDocumentType: z.string().nullable(),
  identityDocumentNumber: z.string().nullable(),
  nextOfKin: z
    .object({
      name: z.string(),
      relationship: z.string().nullable(),
      phone: z.string().nullable(),
      email: z.string().nullable(),
      address: z.string().nullable(),
    })
    .nullable(),
  bankDetails: z
    .object({
      legalName: z.string(),
      details: z.record(z.string(), z.unknown()).meta({ description: "The bank as printed on the signed agreement, with the account number, IBAN and clearing code MASKED to their last four characters (••••6819). The whole values are on the signed PDF only." }),
    })
    .nullable(),
});

export const investmentEntity = z.object({
  id: z.string().uuid(),
  investorId: z.string().uuid(),
  investorRfid: z.string().nullable().meta({ description: "The investor's own RFID (BX-RFID-xxxxxx); null until their first investment has been activated." }),
  packageId: z.string().uuid(),
  agentId: z.string().uuid().nullable(),
  maturityKind: maturityKindSchema.nullable(),
  maturityOutcome: maturityOutcomeSchema.nullable(),
  reinvestedFromInvestmentId: z.string().uuid().nullable().meta({ description: "On a reinvestment: the matured investment its money came from. Null otherwise." }),
  reinvestedIntoInvestmentId: z.string().uuid().nullable().meta({ description: "On a matured investment: the investment started from it by a reinvestment (a cancelled draft does not count). Null while none exists." }),
  principal: z.string(),
  // The real money that actually arrived (Slice 3 short-deposit work) — null until funds are
  // recorded (recordFundsReceivedDev / the future Airwallex webhook, 6.7). NEVER overwrites
  // `principal`, which stays exactly as committed and signed — see CLAUDE.md's short-deposit
  // entry. It's the investor's own money and belongs in their own response.
  amountReceived: z.string().nullable(),
  // Derived, not stored: principal - amountReceived. Null until amountReceived is set (nothing
  // to compare yet). 0 = exact match, positive = short (absorbed by the company up to
  // SHORT_DEPOSIT_ABSORB_LIMIT_USD, or blocking activation above it — see `status`), negative =
  // an overpayment. Exposed explicitly, rather than left for a frontend to compute, so both
  // frontends do the exact same Decimal-correct subtraction the backend already does, instead of
  // risking float-precision drift doing it themselves in JS.
  shortfall: z.string().nullable(),
  currency: z.string(),
  payoutFrequency: payoutFrequencyEnum.nullable(),
  chosenTenureYears: z.number().int().nullable(),
  internalRef: z.string(),
  status: investmentStatusEnum,
  // When the investor said they had sent their payment (POST /investments/{id}/payment-sent) —
  // their own statement, NOT proof: nothing has arrived until status moves past pending_funding.
  // Null if they haven't said so. Kept after funds arrive as history; show it as "you said you
  // sent it" only while status is pending_funding.
  paymentSentAt: z.string().nullable(),
  // On a funding_shortfall investment: when the investor said they had sent the difference (same
  // POST /investments/{id}/payment-sent — while in that status it records this instead of
  // paymentSentAt). Their statement, not proof. Null if they haven't said so.
  topUpSentAt: z.string().nullable(),
  professionalDeclarationAccepted: z.boolean(),
  professionalDeclarationAcceptedAt: z.string().nullable(),
  disclaimerAcceptedAt: z.string().nullable(),
  // The package disclaimer exactly as it stood when the investor accepted it. HTML — render it
  // the way the package disclaimer is rendered (sanitised; never inserted raw).
  disclaimerAcceptedText: z.string().nullable(),
  // Pooled investment: the investor was under the package minimum and accepted the pooling disclaimer. `state` says only whether an administrator has
  // put the investment in a pool yet; nothing about the pool, its other members or its reference is ever shown to an investor.
  poolInvestment: z.object({ state: z.enum(["waiting_for_pool", "in_pool"]) }).nullable().meta({ description: "Null unless the investor accepted pooling. Only the marker: never a pool id, its size or its other investors." }),
  poolingAcceptedAt: z.string().nullable(),
  poolingAcceptedText: z.string().nullable().meta({ description: "The pooling disclaimer exactly as the investor accepted it. HTML: sanitise before rendering." }),
  // The identity, next-of-kin and bank details printed on the agreement the investor signed,
  // frozen at signing. null until then. Show this, not the current profile, for a signed investment.
  agreementPartySnapshot: agreementPartySnapshotEntity.nullable(),
  startDate: z.string().nullable(),
  maturityDate: z.string().nullable().meta({ description: "When the investment ends: the signed date, or the exit date once an early exit has taken effect." }),
  originalMaturityDate: z.string().nullable().meta({ description: "Read only. The maturity date printed on the signed agreement, kept when an early exit moved `maturityDate` to the exit date. Null for an investment whose date never moved." }),
  lockInEnd: z.string().nullable(),
  createdAt: z.string(),
  package: investmentPackageSummaryEntity,
}).meta({
  description:
    `disclaimerAcceptedText (HTML, sanitise before rendering) and agreementPartySnapshot (what the signed agreement says; null before signing) are the investor's own agreement data. status can be "funding_shortfall" — a shortfall over the limit ${BRAND.company} covers automatically blocks activation for an admin to resolve manually; admins see it on the admin investment screens, and an investor sees it as this status value and shortfall's sign/size.`,
});

export const investmentResponseSchema = z.object({ investment: investmentEntity });

export const listInvestmentsResponseSchema = z.object({
  investments: z.array(investmentEntity),
});

// 6.5 Funding instructions. bankDetails is the investment's package's receiving bank account as it
// is now, read live on every request (see CLAUDE.md's package bank details entry) — never
// per-investor data.
// accountNumber/iban/swiftBic are all nullable: not every receiving account has all three (a
// US-style account/routing setup may have no IBAN; an account may have no SWIFT/BIC at all) —
// see packages/schema.ts's packageBankDetailsSchema comment for why each is optional.
const fundingBankDetailsEntity = z.object({
  bankName: z.string(),
  accountName: z.string(),
  accountNumber: z.string().nullable(),
  iban: z.string().nullable(),
  swiftBic: z.string().nullable(),
  // A US receiving account carries TWO different routing numbers, one per rail — both null for
  // a non-US account (confirmed live against the Airwallex sandbox; see CLAUDE.md's
  // payments-webhook entry). Never collapse these into one field — using the wrong one sends
  // the transfer down the wrong rail.
  achRoutingNumber: z.string().nullable(),
  fedwireRoutingNumber: z.string().nullable(),
  bankAddress: z.string(),
  // The rest of the bank's address. null when it doesn't apply (or, for country, on a version
  // recorded before it was captured). country is an ISO 3166-1 alpha-2 code; countryName is the
  // readable form derived from it.
  city: z.string().nullable(),
  stateProvince: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: z.string().nullable(),
  countryName: z.string().nullable(),
  currency: z.string(),
});

export const fundingInstructionsResponseSchema = z.object({
  reference: z.string(),
  bankDetails: fundingBankDetailsEntity,
  notes: z.array(z.string()),
}).meta({
  description:
    "notes[0] states the reference must be included with the transfer; notes[1] states bank charges may reduce the amount received, worded factually since management hasn't decided how a shortfall is treated.",
});
