import { z } from "zod";
import { optionalString, refusedField } from "../../lib/zod";
import { latinName } from "../../lib/latinName";
import { countrySchema } from "../../lib/bankFields";
import { compactBankReference } from "./iban";
import { noMaskCharacters } from "../../lib/maskedInput";

// What an investor sends to set or change the account their payouts and refunds go to. Three parts,
// each sent whole and replacing the stored one (an omitted part keeps what is stored):
//   accountHolder   an individual's first and last name (a company's name is its registered name)
//   accountAddress  the account holder's structured address
//   bankDetails     the bank, the account number or IBAN, and the SWIFT/BIC
// What is required (GET /investors/me/bank-account/requirements) is judged, with plain messages and one
// entry per empty field, by investors/bank/evaluate.ts, not here: nothing in this file refuses an EMPTY
// value, and nothing holds a value to a format. Only a length limit and the ISO country code (a pick from a
// list, not typed) are checked, plus a masked value sent back (maskedInput.ts).

/** A text value where blank (empty or whitespace) means "not given": the field is then reported as missing, or simply left out. */
const given = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (typeof v === "string" ? v.trim() || undefined : v), schema.optional());

export const accountHolderSchema = z.strictObject({ firstName: given(latinName(z.string().max(50))), lastName: given(latinName(z.string().max(50))) });

export const accountAddressSchema = z.strictObject({
  street: given(z.string().max(200)),
  city: given(z.string().max(50)),
  state: given(z.string().max(50)),
  postcode: given(z.string().max(20)),
  country: given(countrySchema).meta({ description: "ISO 3166-1 alpha-2, e.g. GB (not UK)." }),
});

export const bankDetailsSchema = z.object({
  bankName: given(z.string().max(200)),
  country: given(countrySchema),
  // Not an input, on purpose: every payout is in US dollars. Refused rather than silently dropped.
  currency: refusedField("Currency can't be chosen — all investments and payouts are in US dollars."),
  // Plain inputs: stored trimmed, upper-cased and without spaces, held to no format. The one rule is that an account
  // number or an IBAN is given; Airwallex checks the rest in the background and its answer is only recorded.
  accountNumber: optionalString(z.string().max(64).superRefine(noMaskCharacters("Enter the full account number or IBAN, or leave the bank details unchanged")).transform(compactBankReference)),
  iban: optionalString(z.string().max(50).superRefine(noMaskCharacters("Enter the full account number or IBAN, or leave the bank details unchanged")).transform(compactBankReference)),
  // Required, but held to no format (no length rule, no check of its country letters): stored without spaces, upper-cased.
  swiftBic: given(z.string().max(34).transform(compactBankReference)),
  // A US routing number, a UK sort code, ... Optional; sent to Airwallex with the account.
  localClearingCode: optionalString(z.string().max(34).superRefine(noMaskCharacters("Enter the full sort code or routing number, or leave the bank details unchanged"))),
  additionalDetails: z.record(z.string(), z.string().max(200)).optional(),
});
export type BankDetailsInput = z.infer<typeof bankDetailsSchema>;
export type AccountHolderInput = z.infer<typeof accountHolderSchema>;
export type AccountAddressInput = z.infer<typeof accountAddressSchema>;

export const bankAccountChangeFields = {
  accountHolder: accountHolderSchema.optional(),
  accountAddress: accountAddressSchema.optional(),
  bankDetails: bankDetailsSchema.optional(),
};

export const submitBankAccountChangeSchema = z
  .strictObject(bankAccountChangeFields)
  .refine((b) => b.accountHolder !== undefined || b.accountAddress !== undefined || b.bankDetails !== undefined, {
    message: "Provide at least one of accountHolder, accountAddress or bankDetails",
  });
export type SubmitBankAccountChangeInput = z.infer<typeof submitBankAccountChangeSchema>;

export const confirmBankChangeSchema = z.strictObject({
  code: z.string().trim().regex(/^\d{6}$/, "The code is the 6 digits we emailed you"),
});
export const bankChangeIdParamSchema = z.object({ changeId: z.string().uuid() });
export const bankRequirementsQuerySchema = z.object({ country: countrySchema });
export const investorIdParamSchema = z.object({ investorId: z.string().uuid() });

// ---------------------------------------------------------------- responses

export const bankFieldRequirementEntity = z.object({
  name: z.string().meta({ description: "The request-body path to send this value in, e.g. bankDetails.iban or accountAddress.postcode." }),
  label: z.string().meta({ description: "Written for the investor — use as the field's label." }),
  required: z.boolean().meta({ description: "Never true for the IBAN or the account number: see `oneOf`. No field has a format rule." }),
});

export const bankRequirementsEntity = z
  .object({
    country: z.string().nullable(),
    entityType: z.enum(["individual", "company"]),
    currency: z.literal("USD"),
    fields: z.array(bankFieldRequirementEntity),
    oneOf: z.array(z.array(z.string())).meta({ description: "Groups of field names where at least one must be given: always the account number or the IBAN (neither has a format rule of its own)." }),
  })
  .meta({ id: "BankRequirements", description: "What the bank-details form asks for: the same list for every country (bank country, bank name, the holder's first and last name for an individual, an account number or an IBAN, a SWIFT/BIC are required; the holder's address is optional). Render the form from `fields`." });

const bankIssueEntity = z.object({
  field: z.string(),
  label: z.string(),
  kind: z.literal("missing"),
  message: z.string().meta({ description: "A sentence for the investor. Show as-is." }),
});

export const bankReadinessEntity = z
  .object({
    complete: z.boolean().meta({ description: "Every required detail is given." }),
    ready: z.boolean().optional().meta({ description: "Admin responses only. Complete AND accepted by Airwallex — the only state a refund or payout can be sent to." }),
    missing: z.array(bankIssueEntity).meta({ description: "The required details that are still empty." }),
    validationStatus: z.enum(["validated", "not_validated", "refused"]).optional().meta({ description: "Admin responses only: what Airwallex's background check of the details answered." }),
  })
  .meta({ id: "BankReadiness" });

const addressEntity = z.object({
  street: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  postcode: z.string().nullable(),
  country: z.string().nullable(),
});

const maskedBankDetailsEntity = z.object({
  bankName: z.string().nullable(),
  country: z.string().nullable(),
  accountReference: z.string().nullable().meta({ description: "The account number or IBAN masked to its last four characters. The full number is never returned." }),
  swiftBic: z.string().nullable(),
  localClearingCode: z.string().nullable(),
});

export const bankAccountEntity = z
  .object({
    id: z.string().uuid(),
    entityType: z.enum(["individual", "company"]),
    legalName: z.string(),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    currency: z.literal("USD"),
    address: addressEntity.nullable(),
    bankDetails: maskedBankDetailsEntity,
    detailsChangedAt: z.string().nullable().meta({ description: "When the details were last changed. Null when it was not recorded (the account predates change tracking)." }),
    validation: z
      .object({
        status: z.enum(["validated", "not_validated", "refused"]),
        validatedAt: z.string().nullable(),
        message: z.string().nullable().meta({ description: "Why Airwallex refused the details; null unless status is refused." }),
      })
      .optional()
      .meta({ description: "Admin responses only. Airwallex checks the details in the background and the investor is never shown its answer." }),
  })
  .meta({ id: "BankAccount" });

export const pendingBankChangeEntity = z
  .object({
    id: z.string().uuid(),
    expiresAt: z.string(),
    resendAvailableAt: z.string(),
    resendsLeft: z.number().int(),
    attemptsLeft: z.number().int(),
  })
  .meta({ id: "PendingBankChange", description: "A change waiting for the 6-digit code emailed to the investor. It applies only once the code is confirmed." });

/** What a save of bank details returns. */
export const bankChangeOutcomeEntity = z
  .object({
    status: z.enum(["unchanged", "applied", "pending_confirmation"]),
    change: pendingBankChangeEntity.nullable().meta({ description: "Set only for pending_confirmation." }),
    bankAccount: bankAccountEntity.nullable().meta({ description: "Set only for applied: the saved account." }),
    readiness: bankReadinessEntity.nullable().meta({ description: "Set only for applied." }),
  })
  .meta({
    id: "BankChangeOutcome",
    description:
      "unchanged = nothing differed from what is saved, so nothing happened (no code, no history, no email). applied = the details did not exist before, so they were saved at once with no code (HTTP 200). pending_confirmation = a change to existing details: a code was emailed and nothing applies until it is confirmed (HTTP 202).",
  });

export const ownBankAccountResponseSchema = z.object({
  bankAccount: bankAccountEntity.nullable(),
  readiness: bankReadinessEntity,
  pendingChange: pendingBankChangeEntity.nullable(),
});

export const submitBankChangeResponseSchema = z.object({ outcome: bankChangeOutcomeEntity });
export const confirmBankChangeResponseSchema = z.object({ bankAccount: bankAccountEntity, readiness: bankReadinessEntity });
export const cancelBankChangeResponseSchema = z.object({
  change: z.object({ id: z.string().uuid(), status: z.literal("cancelled") }),
});
export const resendBankChangeResponseSchema = z.object({ change: pendingBankChangeEntity });
export const bankRequirementsResponseSchema = z.object({ requirements: bankRequirementsEntity });

const historyEntity = z.object({
  id: z.string().uuid(),
  kind: z.enum(["first_entry", "change"]),
  changedFields: z.array(z.string()),
  before: z.record(z.string(), z.unknown()).nullable().meta({ description: "The previous details, masked. Null for a first entry." }),
  after: z.record(z.string(), z.unknown()).meta({ description: "The new details, masked." }),
  createdAt: z.string(),
});

export const adminBankAccountResponseSchema = z.object({
  investor: z.object({ id: z.string().uuid(), name: z.string(), email: z.string(), rfid: z.string().nullable() }),
  bankAccount: bankAccountEntity.nullable(),
  readiness: bankReadinessEntity,
  pendingChange: z.object({ expiresAt: z.string() }).nullable().meta({ description: "Whether the investor has a change waiting for their code. Nothing of the proposed details is shown." }),
  history: z.array(historyEntity),
});
