import { z } from "zod";
import {
  EsignEnvelopeStatus,
  EsignFieldFillMode,
  EsignFieldType,
  EsignRecipientStatus,
  EsignRoleKey,
  PayoutFrequency,
} from "../generated/prisma/client";
import { esignFieldPositionSchema } from "./fieldPosition";
import { FIELD_FORMATS } from "./palette";
import { ESIGN_SIGNATURE_MAX_SIZE_BYTES } from "../config/constants";
import { bankChangeOutcomeEntity, pendingBankChangeEntity } from "../investors/bank/schema";
import { agreementProfileEntity, agreementRequirementsEntity, identityDocumentTypeEnum } from "../investors/schema";
import { BRAND } from "../config/brand";

const fieldTypeEnum = z.enum(Object.values(EsignFieldType) as [EsignFieldType, ...EsignFieldType[]]);
const fillModeEnum = z.enum(Object.values(EsignFieldFillMode) as [EsignFieldFillMode, ...EsignFieldFillMode[]]);
const roleKeyEnum = z.enum(Object.values(EsignRoleKey) as [EsignRoleKey, ...EsignRoleKey[]]);
const payoutFrequencyEnum = z.enum(Object.values(PayoutFrequency) as [PayoutFrequency, ...PayoutFrequency[]]);
const envelopeStatusEnum = z.enum(Object.values(EsignEnvelopeStatus) as [EsignEnvelopeStatus, ...EsignEnvelopeStatus[]]);
const recipientStatusEnum = z.enum(
  Object.values(EsignRecipientStatus) as [EsignRecipientStatus, ...EsignRecipientStatus[]],
);

export const investmentIdParamSchema = z.object({ investmentId: z.string().uuid() });
export const envelopeIdParamSchema = z.object({ envelopeId: z.string().uuid() });

// --- Signing ---

export const signatureInputSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("drawn"), objectKey: z.string().min(1) }),
  z.object({ method: z.literal("typed"), text: z.string().trim().min(1).max(200) }),
]);
export type SignatureInput = z.infer<typeof signatureInputSchema>;

// One flat array covers every field kind the engine supports — a signer_entered field (type
// checked server-side against esign_fields.type) submits `value`; a signature/initials field
// submits `signature`. This is what lets the same request shape support an arbitrary number of
// signature fields per role (e.g. a future "initial every page" template) without any
// agreement-specific special-casing.
const fieldValueInputSchema = z
  .object({
    fieldId: z.string().uuid(),
    value: z.string().max(2000).optional(),
    signature: signatureInputSchema.optional(),
  })
  .refine((v) => (v.value !== undefined) !== (v.signature !== undefined), {
    message: "Provide exactly one of value or signature",
  });

export const signEnvelopeSchema = z.object({
  // Who signs besides the investor (lib/esignSigners.ts): every signer the investor said is here, by key, in person on this device. A
  // signer left out is skipped entirely (their boxes are ignored, required or not, and no recipient is made); every required one must be
  // listed. No separate link, account or email: the Slice 3 decision for the witness, now for every signer.
  presentRoles: z
    .array(z.string().min(1).max(40))
    .max(20)
    .optional()
    .meta({
      description:
        "The keys (signers[].key from the envelope) of every signer besides the investor who is signing now, on this device, after the investor. Every signer with required: true must be listed (else 422 ROLE_REQUIRED); a key that isn't one of this agreement's signers is 422 ROLE_UNKNOWN. A signer left out is skipped: their boxes are ignored and nothing is recorded for them.",
    }),
  // Kept for an app that hasn't switched to presentRoles: true = the witness only.
  witnessPresent: z.boolean().optional().meta({
    description:
      "Deprecated: send presentRoles instead. true means presentRoles [\"witness\"], false or left out means none. Sent together with presentRoles, the two must agree about the witness (else 422 PRESENT_ROLES_CONFLICT). true on an agreement with no witness: 400.",
  }),
  values: z.array(fieldValueInputSchema).max(100),
});
export type SignEnvelopeInput = z.infer<typeof signEnvelopeSchema>;

export const signaturePresignSchema = z.object({
  mimeType: z.literal("image/png"),
  sizeBytes: z.number().int().positive().max(ESIGN_SIGNATURE_MAX_SIZE_BYTES),
});
export type SignaturePresignInput = z.infer<typeof signaturePresignSchema>;

// --- Response shapes (openapi/document.ts only) ---

export const esignFieldEntity = z
  .object({
    id: z.string().uuid(),
    type: fieldTypeEnum,
    fillMode: fillModeEnum,
    label: z.string().nullable(),
    // The merge key this field prints (e.g. "investor.fullName") for fillMode=auto; null for
    // signer-entered and signature fields. Read this instead of inferring from type/label.
    dataBinding: z.string().nullable(),
    page: z.number().int(),
    position: esignFieldPositionSchema,
    required: z.boolean(),
    options: z.unknown().nullable(),
    format: z.enum(FIELD_FORMATS).nullable().meta({
      description: "For a box the signer types into, what it must hold (checked at signing): text, email, phone (with its country code; spaces, brackets, dashes and dots are ignored) or address. A name box (type full_name) must be in Latin letters (422 NAME_NOT_LATIN). null for anything else.",
    }),
    templateRoleKey: roleKeyEnum.nullable().meta({ description: "The kind of signer who fills it: investor, witness, or additional (a signer the admin named; see signerKey)." }),
    signerKey: z.string().nullable().meta({ description: "Who fills it: \"investor\" or the key of one of signers[]. null: no signer (treated as the investor's)." }),
  })
  .meta({ id: "EsignField" });

export const esignSignerEntity = z
  .object({
    key: z.string().meta({ description: "The signer's key: what presentRoles lists and fields[].signerKey names (e.g. witness, guarantor)." }),
    label: z.string().meta({ description: "The signer's name as people read it, e.g. Guarantor." }),
    required: z.boolean().meta({ description: "true: they must sign now (list them in presentRoles). false: ask the investor the prompt; list them only if the answer is yes." }),
    signingOrder: z.number().int().nullable().meta({ description: "The order they sign in, after the investor." }),
    prompt: z.string().meta({ description: "The question to ask the investor about an optional signer, e.g. \"Do you have a Guarantor?\"." }),
  })
  .meta({ id: "EsignSigner" });

export const esignEnvelopeEntity = z
  .object({
    id: z.string().uuid(),
    templateId: z.string().uuid(),
    investmentId: z.string().uuid().nullable(),
    status: envelopeStatusEnum,
    documentHash: z.string().nullable(),
    completedDate: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: "EsignEnvelope" });

export const esignRecipientEntity = z
  .object({
    id: z.string().uuid(),
    role: z.string().nullable(),
    status: recipientStatusEnum,
    displayName: z.string().nullable(),
    signedDate: z.string().nullable(),
  })
  .meta({ id: "EsignRecipient" });

export const startEnvelopeResponseSchema = z.object({
  envelope: esignEnvelopeEntity,
  fields: z.array(esignFieldEntity),
  signers: z.array(esignSignerEntity).meta({
    description:
      "Everyone who signs besides the investor, in signing order. Each signs in person on this device, after the investor: ask about each optional one (prompt), collect the boxes whose signerKey is theirs (name, and any email, phone or address), then hand them the device for their signature. Empty: the investor signs alone.",
  }),
  requirements: agreementRequirementsEntity.meta({
    description:
      "What the agreement still needs from the investor. Opening the document is allowed with details missing (they can be corrected on the document), but signing is refused until requirements.complete is true — so show what is missing before the investor tries to sign.",
  }),
});

export const signEnvelopeResponseSchema = z.object({
  envelope: esignEnvelopeEntity,
  recipients: z.array(esignRecipientEntity),
});

export const signaturePresignResponseSchema = z.object({
  uploadUrl: z.string().meta({ description: "Pre-signed S3 PUT url — PUT the drawn signature PNG directly here" }),
  objectKey: z.string(),
  expiresIn: z.number().int(),
});

export const downloadResponseSchema = z.object({
  url: z.string().meta({ description: "Pre-signed S3 GET url, short-lived" }),
});

// --- Correcting party details while signing ---

export { correctPartyDetailsSchema } from "../investors/schema";

export const partyDetailsEntity = z
  .object({
    envelopeId: z.string().uuid(),
    editable: z.boolean().meta({
      description: "True while the agreement is unsigned. Once signed (or no longer open), nothing can be corrected and PATCH returns 409.",
    }),
    partyType: z.enum(["individual", "business"]),
    fullName: z.string(),
    email: z.string().meta({ description: "Read-only — see readOnlyFields." }),
    phone: z.string(),
    nationality: z.string().nullable().meta({
      description: "Nationality (individual) or jurisdiction of incorporation (company) — exactly what the agreement prints.",
    }),
    address: z.string().nullable().meta({ description: "Residential (individual) or registered (company) address, as printed." }),
    taxId: z.string().nullable(),
    identityDocumentType: identityDocumentTypeEnum.nullable(),
    identityDocumentNumber: z.string().nullable().meta({
      description: "Passport / national ID number (individual) or company registration number (company) — the value in the agreement's \"Passport / Registration No.\" row.",
    }),
    nextOfKin: agreementProfileEntity.shape.nextOfKin,
    bankAccount: z
      .object({
        legalName: z.string(),
        firstName: z.string().nullable(),
        lastName: z.string().nullable(),
        currency: z.string().meta({ description: "Always USD — never asked for or stored." }),
        address: z
          .object({ street: z.string().nullable(), city: z.string().nullable(), state: z.string().nullable(), postcode: z.string().nullable(), country: z.string().nullable() })
          .nullable(),
        details: z.record(z.string(), z.unknown()).meta({ description: "The bank, masked: the account number or IBAN shows only its last four characters (accountReference)." }),
      })
      .nullable()
      .meta({ description: "The payout bank account the agreement prints, masked. Changing it goes through a confirmation code: see pendingBankChange." }),
    pendingBankChange: pendingBankChangeEntity.nullable().meta({ description: "A bank-details change waiting for the investor's emailed code. Signing is refused (409) while one is waiting." }),
    requirements: agreementRequirementsEntity.meta({
      description:
        "What is still needed before this agreement can be signed — the same shape and rules as GET /investors/me/agreement-profile. Signing is refused (422, AGREEMENT_DETAILS_INCOMPLETE) until complete.",
    }),
    readOnlyFields: z
      .array(z.object({ field: z.string(), reason: z.string().meta({ description: "Written for the investor — show it as-is." }) }))
      .meta({ description: "Fields shown on the agreement that can't be corrected here, with the reason." }),
  })
  .meta({ id: "AgreementPartyDetails" });

export const partyDetailsResponseSchema = z.object({ partyDetails: partyDetailsEntity });

export const correctPartyDetailsResponseSchema = z.object({
  partyDetails: partyDetailsEntity,
  bankAccountChange: bankChangeOutcomeEntity.nullable().meta({ description: "What happened to the bank-account parts of the request (accountHolder, accountAddress, bankDetails): applied at once (the details did not exist yet), a change to existing details waiting for the emailed code, or unchanged. Null when none were sent." }),
  changed: z.array(z.string()).meta({
    description: "The fields whose value on the agreement actually changed (empty if everything sent matched what was already there). Re-fetch the preview PDF after a change.",
  }),
});

// --- Correcting the commercial terms while signing ---

// Written for the investor — shown as-is next to the field, and in the refusal when a client sends
// one of these fields anyway.
export const AMOUNT_LOCKED_REASON =
  "The amount can't be changed while you sign, because your payment reference and payment instructions are prepared from it. To change it, go back to the step where you chose your amount and terms, update it there, and then come back to sign.";
export const PACKAGE_LOCKED_REASON =
  "The package is the one you chose when you started this investment. To invest in a different package, start a new investment.";
export const REFERENCE_LOCKED_REASON = `The agreement's reference number is issued by ${BRAND.company} and can't be changed.`;
export const FIXED_TENURE_LOCKED_REASON = "This package has a fixed lock-in period, set by the package itself, so it can't be changed.";
const OTHER_TERMS_LOCKED_REASON =
  "Only the payout frequency, and the lock-in period on a package where you choose it, can be changed here.";

const AMOUNT_KEYS = new Set(["principal", "amount", "investmentAmount", "amountReceived"]);
const PACKAGE_KEYS = new Set(["packageId", "packageName", "package"]);
const REFERENCE_KEYS = new Set(["internalRef", "reference", "agreementReference"]);

// PATCH /esign/envelopes/:envelopeId/terms. Strict on purpose, like the party-details body: a
// client that sends the amount here would otherwise believe it worked. The refusal explains why
// and where to change it instead.
export const correctAgreementTermsSchema = z
  .strictObject(
    {
      payoutFrequency: payoutFrequencyEnum.optional().meta({
        description: "Must be one of the options the package offers (see `payoutOptions` on GET .../terms).",
      }),
      chosenTenureYears: z.number().int().min(1).max(5).optional().meta({
        description: "Only for a package where the investor chooses the lock-in period (`tenureEditable`); refused for a fixed-tenure package.",
      }),
    },
    {
      error: (issue) => {
        if (issue.code !== "unrecognized_keys") return undefined;
        const reasons = new Set<string>();
        for (const key of issue.keys as string[]) {
          if (AMOUNT_KEYS.has(key)) reasons.add(AMOUNT_LOCKED_REASON);
          else if (PACKAGE_KEYS.has(key)) reasons.add(PACKAGE_LOCKED_REASON);
          else if (REFERENCE_KEYS.has(key)) reasons.add(REFERENCE_LOCKED_REASON);
          else reasons.add(OTHER_TERMS_LOCKED_REASON);
        }
        return [...reasons].join(" ");
      },
    },
  )
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    message: "Provide at least one term to correct",
  });
export type CorrectAgreementTermsInput = z.infer<typeof correctAgreementTermsSchema>;

export const agreementTermsEntity = z
  .object({
    envelopeId: z.string().uuid(),
    editable: z.boolean().meta({
      description: "True while the agreement is unsigned. Once signed (or no longer open), nothing can be corrected and PATCH returns 409.",
    }),
    packageName: z.string().meta({ description: "Read-only — see readOnlyFields." }),
    amount: z.object({ value: z.string(), currency: z.string() }).meta({
      description: "Read-only on the agreement — see readOnlyFields for why and where to change it instead. `value` is a decimal string.",
    }),
    payoutFrequency: payoutFrequencyEnum.nullable(),
    payoutOptions: z.array(payoutFrequencyEnum).meta({ description: "The payout frequencies this package offers — `payoutFrequency` must be one of them." }),
    tenureEditable: z.boolean().meta({ description: "True for a package where the investor chooses the lock-in period." }),
    chosenTenureYears: z.number().int().nullable().meta({ description: "The lock-in period the investor chose (dynamic packages); null for a fixed-tenure package." }),
    fixedTenureYears: z.number().int().nullable().meta({ description: "A fixed-tenure package's own lock-in period; null for a dynamic package." }),
    tenureRange: z.object({ min: z.number().int(), max: z.number().int() }).meta({ description: "Valid values for `chosenTenureYears` when `tenureEditable`." }),
    readOnlyFields: z
      .array(z.object({ field: z.string(), reason: z.string().meta({ description: "Written for the investor — show it as-is." }) }))
      .meta({ description: "Terms shown on the agreement that can't be changed here, with the reason." }),
  })
  .meta({ id: "AgreementTerms" });

export const agreementTermsResponseSchema = z.object({ terms: agreementTermsEntity });

export const correctAgreementTermsResponseSchema = z.object({
  terms: agreementTermsEntity,
  changed: z.array(z.string()).meta({
    description: "The terms whose value actually changed (empty if everything sent matched what was already there). Re-fetch the preview PDF after a change.",
  }),
});
