import { z } from "zod";
import { hasMaskCharacters, noMaskCharacters } from "../lib/maskedInput";
import { IdentityDocumentType } from "../generated/prisma/client";
import { optionalString, refusedField } from "../lib/zod";
import { latinName } from "../lib/latinName";
import { countrySchema } from "../lib/bankFields";
import { phoneNumberSchema } from "../auth/schema";
import {
  bankAccountChangeFields,
  bankAccountEntity,
  bankChangeOutcomeEntity,
  bankDetailsSchema,
  pendingBankChangeEntity,
  type BankDetailsInput,
} from "./bank/schema";

export { bankDetailsSchema };
export type { BankDetailsInput };

export const identityDocumentTypeEnum = z.enum(
  Object.values(IdentityDocumentType) as [IdentityDocumentType, ...IdentityDocumentType[]],
);

// Passport/national ID numbers vary wildly by country (length, letters vs digits, separators)
// — this deliberately does NOT enforce a per-country format, only a sane envelope (real-world
// numbers run roughly 3-20 characters; 30 leaves headroom without accepting garbage), so a
// genuinely valid number from any country is never rejected. Spaces/hyphens/slashes allowed
// since some countries' ID numbers include them (e.g. "AB-1234567", "1234 567 890").
// The investor's own view shows this number masked (••••4567). A client that sends that back instead of leaving the field out gets a
// message that says so, not a complaint about characters.
const identityDocumentNumberSchema = z
  .string()
  .trim()
  .refine((v) => !hasMaskCharacters(v), { message: "Enter the full document number or leave it unchanged", abort: true })
  .min(3)
  .max(30)
  .regex(/^[A-Za-z0-9 \-/]+$/, "Only letters, digits, spaces, hyphens and slashes are allowed");

// The payout bank account (accountHolder, accountAddress, bankDetails) is defined in bank/schema.ts. On
// these endpoints it travels beside the other agreement details, but it never applies at once: it
// becomes a pending change that the investor confirms with an emailed code.
const legalNameRefused = refusedField("The account holder is entered as a first and last name (accountHolder), not a single legal name.");

// Next of kin — optional (management hasn't confirmed mandatory, see Slice3 plan open
// question #4). `name` is required only once the block itself is provided at all — an
// investor can't submit a relationship/phone with no name attached to it.
const nextOfKinSchema = z.object({
  name: latinName(z.string().min(1).max(200)),
  relationship: optionalString(z.string().max(100)),
  phone: optionalString(z.string().max(30)),
  email: optionalString(z.string().email()),
  address: optionalString(z.string().max(1000)),
});
export type NextOfKinInput = z.infer<typeof nextOfKinSchema>;

// PATCH /investors/me/agreement-profile — every field independently optional (partial
// update). Three-state semantics on the nullable ones (identityDocumentType,
// identityDocumentNumber, nextOfKin): key omitted -> untouched; explicit `null` -> cleared; a real
// value -> set. The bank account parts have no "clear": each present part replaces the stored one,
// as a pending change.
export const updateAgreementProfileSchema = z.object({
  identityDocumentType: z.union([identityDocumentTypeEnum, z.null()]).optional(),
  identityDocumentNumber: identityDocumentNumberSchema.nullable().optional(),
  nextOfKin: z.union([nextOfKinSchema, z.null()]).optional(),
  legalName: legalNameRefused,
  ...bankAccountChangeFields,
});
export type UpdateAgreementProfileInput = z.infer<typeof updateAgreementProfileSchema>;

// PATCH /esign/envelopes/:envelopeId/party-details — the investor correcting the party details
// printed on their agreement while signing it. Everything here is written to the investor's own
// record (see CLAUDE.md's agreement-corrections entry); the document is then re-merged from it.
//
// Strict on purpose: the commercial terms (amount, payout frequency, tenure) and anything derived
// (package name, agreement reference) are NOT correctable here and must fail loudly rather than
// be silently ignored — a client that sends `principal` here would otherwise believe it worked.
// Email is not correctable either (it is the sign-in identity). Keys omitted are untouched; the
// four text fields can't be cleared, only replaced. identityDocumentType/Number, nextOfKin,
// legalName and bankDetails have the same meaning (and the same three-state null handling) as on
// PATCH /investors/me/agreement-profile, which shares the code that applies them.
const correctableText = (max: number) => z.string().trim().min(1).max(max);

export const correctPartyDetailsSchema = z
  .strictObject({
    fullName: latinName(correctableText(200)).optional(),
    phone: phoneNumberSchema.optional(),
    nationality: countrySchema.optional(), // an ISO alpha-2 code; the agreement prints the country's name
    address: correctableText(1000).optional(),
    taxId: correctableText(50).superRefine(noMaskCharacters("Enter the full tax ID or leave it unchanged")).optional(),
    identityDocumentType: z.union([identityDocumentTypeEnum, z.null()]).optional(),
    identityDocumentNumber: identityDocumentNumberSchema.nullable().optional(),
    nextOfKin: z.union([nextOfKinSchema, z.null()]).optional(),
    legalName: legalNameRefused,
    ...bankAccountChangeFields,
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    message: "Provide at least one detail to correct",
  });
export type CorrectPartyDetailsInput = z.infer<typeof correctPartyDetailsSchema>;

// Response shapes
const nextOfKinEntity = z.object({
  name: z.string(),
  relationship: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  address: z.string().nullable(),
});

// What the agreement needs before it can be signed — see investors/agreementRequirements.ts.
// Returned by every read/write of these details so a client never keeps its own list.
const agreementRequirementEntity = z.object({
  key: z.string().meta({ description: "Stable identifier, safe to key on." }),
  label: z.string().meta({ description: "Written for the investor — use it as the field's label." }),
  fields: z.array(z.string()).meta({
    description:
      "Where it is supplied, as request-body paths (e.g. bankDetails.swiftBic). When there are several, any ONE of them satisfies the requirement (account number or IBAN).",
  }),
});

export const agreementRequirementsEntity = z
  .object({
    complete: z.boolean().meta({ description: "True when nothing is missing — the details do not stop the agreement being signed." }),
    required: z.array(agreementRequirementEntity).meta({
      description:
        "Everything required of this investor, filled in or not — mark exactly these as required. Differs by investor type (a company has no identity-document fields; its registration number comes from its verified business record). Next of kin and tax ID are not required.",
    }),
    missing: z
      .array(agreementRequirementEntity.extend({ message: z.string().meta({ description: "A sentence for the investor saying what to add. Show as-is." }) }))
      .meta({ description: "The required items still missing, in form order." }),
  })
  .meta({
    id: "AgreementRequirements",
    description:
      "The identity document and next of kin can be saved part-way. The bank account cannot: a save with any required bank detail empty is refused (422 BANK_DETAILS_INVALID, details.fieldErrors per field), though a record saved before that rule stays as it is and is listed here as missing. All of it is enforced when the agreement is SIGNED, which is refused (422, code AGREEMENT_DETAILS_INCOMPLETE, with the same missing list) if anything is missing.",
  });

export const agreementProfileEntity = z.object({
  identityDocumentType: identityDocumentTypeEnum.nullable(),
  identityDocumentNumber: z
    .string()
    .nullable()
    .meta({ description: "The investor's own record only, masked to its last four characters (••••1234) - the whole number is never returned here. To change it, send the new number in a PATCH." }),
  nextOfKin: nextOfKinEntity.nullable(),
  investingAccount: bankAccountEntity.nullable().meta({ description: "The payout bank account, masked: the account number or IBAN shows only its last four characters." }),
});

export const agreementProfileResponseSchema = z.object({
  agreementProfile: agreementProfileEntity,
  requirements: agreementRequirementsEntity,
  pendingBankChange: pendingBankChangeEntity.nullable().meta({ description: "A bank-details change waiting for the investor's emailed code, if any. Signing is refused (409) while one is waiting." }),
  bankAccountChange: bankChangeOutcomeEntity.nullable().meta({ description: "Only on PATCH: what happened to the bank-account parts of the request (applied at once when no bank details existed yet; waiting for the emailed code when it changes existing ones; or unchanged). Null when none were sent. Everything else in the request applied at once." }),
});
