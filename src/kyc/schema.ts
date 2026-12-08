import { z } from "zod";
import { KycStep, KycType, SourceOfFundsType } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { latinName } from "../lib/latinName";
import { INVESTOR_KYC_STATUSES } from "./investorSafeFields";
import { countrySchema } from "../lib/bankFields";
import {
  beneficialOwnerEntity,
  companyDirectorEntity,
  companyKycEntity,
  kycDocumentInvestorEntity,
  kycEventEntity,
  kycIndividualDetailsEntity,
  kycProfileInvestorEntity,
  kycReviewInvestorEntity,
  sourceOfFundsEntity,
  uboRecordEntity,
} from "../openapi/entities";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD");
const decimalString = z.string().regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount");

const kycTypeEnum = z.enum(Object.values(KycType) as [KycType, ...KycType[]]);
const sourceOfFundsTypeEnum = z.enum(
  Object.values(SourceOfFundsType) as [SourceOfFundsType, ...SourceOfFundsType[]],
);

// B2
export const basicInfoSchema = z
  .object({
    fullLegalName: latinName(z.string().min(1).max(200)),
    dateOfBirth: isoDate,
    // Countries are ISO 3166-1 alpha-2 codes ("PK"), never free text. A nationality is held as the code of the country too.
    nationality: countrySchema,
    countryOfResidence: countrySchema,
    countryOfCitizenship: countrySchema,
    expectedInvestmentAmount: decimalString,
    taxId: optionalString(z.string().max(50)),
    isPep: z.boolean(),
    pepDetails: optionalString(z.string().max(2000)),
    heardAboutUs: optionalString(z.string().max(200)),
  })
  .refine((d) => !d.isPep || !!d.pepDetails, {
    message: "pepDetails is required when isPep is true",
    path: ["pepDetails"],
  });
export type BasicInfoInput = z.infer<typeof basicInfoSchema>;

// B3
export const investorTypeSchema = z.object({
  kycType: kycTypeEnum,
  actingOnBehalf: z.boolean(),
});
export type InvestorTypeInput = z.infer<typeof investorTypeSchema>;

// B4a
export const individualDetailsSchema = z.object({
  fatherOrHusbandName: optionalString(latinName(z.string().max(200))),
  residentialAddress: z.string().min(1),
  occupation: optionalString(z.string().max(150)),
  employerName: optionalString(z.string().max(200)),
});
export type IndividualDetailsInput = z.infer<typeof individualDetailsSchema>;

// B4b
// `id` (optional): pass back the id from a previous B1/B4b response to update that row in
// place; omit it to create a new row. This keeps director/UBO/beneficial-owner ids stable
// across re-saves so a `kyc_documents.owner_id` pointing at one never gets orphaned — see
// upsertCompany in service.ts.
const directorSchema = z.object({
  id: optionalString(z.string().uuid()),
  fullName: latinName(z.string().min(1).max(200)),
  nationality: optionalString(countrySchema),
  designation: optionalString(z.string().max(100)),
  isAuthorizedSignatory: z.boolean().optional(),
});

const uboRecordSchema = z.object({
  id: optionalString(z.string().uuid()),
  fullName: latinName(z.string().min(1).max(200)),
  nationality: optionalString(countrySchema),
  ownershipPercentage: optionalString(decimalString),
  isPep: z.boolean().optional(),
});

const beneficialOwnerSchema = z.object({
  id: optionalString(z.string().uuid()),
  fullName: latinName(z.string().min(1).max(200)),
  nationality: optionalString(countrySchema),
  relationship: optionalString(z.string().max(100)),
});

export const companySchema = z.object({
  companyName: latinName(z.string().min(1).max(200)),
  regNumber: z.string().min(1).max(100),
  jurisdiction: countrySchema, // the country of incorporation, as an ISO alpha-2 code
  incorporationDate: optionalString(isoDate),
  natureOfBusiness: optionalString(z.string().max(200)),
  registeredAddress: z.string().min(1),
  taxId: optionalString(z.string().max(50)),
  bankDetails: z.record(z.string(), z.unknown()).optional(),
  directors: z.array(directorSchema).min(1),
  uboRecords: z.array(uboRecordSchema).optional(),
  beneficialOwners: z.array(beneficialOwnerSchema).optional(),
});
export type CompanyInput = z.infer<typeof companySchema>;

// B8
export const sourceOfFundsSchema = z.object({
  primarySource: sourceOfFundsTypeEnum,
  sourceOfWealth: optionalString(z.string().max(500)),
  annualIncome: optionalString(decimalString),
  currency: optionalString(z.string().length(3)),
  explanation: optionalString(z.string().max(2000)),
});
export type SourceOfFundsInput = z.infer<typeof sourceOfFundsSchema>;

// B9
export const submitSchema = z.object({
  declarationAccepted: z.boolean(),
});
export type SubmitInput = z.infer<typeof submitSchema>;

// --- Response shapes (openapi/document.ts only — not used for request validation) ---

// B1's companyKyc nests directors/uboRecords (from the Prisma `include`) plus
// beneficialOwners (merged in manually — see getMyKyc in service.ts)
const companyKycWithChildrenB1 = companyKycEntity.extend({
  directors: z.array(companyDirectorEntity),
  uboRecords: z.array(uboRecordEntity),
  beneficialOwners: z.array(beneficialOwnerEntity),
});

// B1 — reviews[] is investor-safe (decision + notes + createdAt only, see
// kycReviewInvestorEntity) and chronologically ordered (oldest first). events[] is the
// milestone log (submitted/resubmitted/under_review/restarted), same ordering. documents[]
// uses the investor-safe document projection (kycDocumentInvestorEntity) — see CLAUDE.md's
// kyc_documents field classification.
export const kycMeResponseSchema = z.object({
  kycProfile: kycProfileInvestorEntity,
  individualDetails: kycIndividualDetailsEntity.nullable(),
  companyKyc: companyKycWithChildrenB1.nullable(),
  documents: z.array(kycDocumentInvestorEntity),
  sourceOfFunds: sourceOfFundsEntity.nullable(),
  reviews: z.array(kycReviewInvestorEntity),
  events: z.array(kycEventEntity),
  currentStep: z.enum(Object.values(KycStep) as [KycStep, ...KycStep[]]).nullable(),
  status: z.enum(INVESTOR_KYC_STATUSES),
});

// B2, B3, and B11 all just echo back the updated kycProfile — investor-safe projection, same
// reasoning as kycMeResponseSchema above.
export const kycProfileEnvelopeResponseSchema = z.object({
  kycProfile: kycProfileInvestorEntity,
});

// B4a
export const individualDetailsResponseSchema = z.object({
  individualDetails: kycIndividualDetailsEntity,
});

// B4b — companyKyc here is the raw row; directors/uboRecords/beneficialOwners are siblings,
// not nested (unlike B1's shape above)
export const companyResponseSchema = z.object({
  companyKyc: companyKycEntity,
  directors: z.array(companyDirectorEntity),
  uboRecords: z.array(uboRecordEntity),
  beneficialOwners: z.array(beneficialOwnerEntity),
});

// B8
export const sourceOfFundsResponseSchema = z.object({
  sourceOfFunds: sourceOfFundsEntity,
});

// B9
export const submitResponseSchema = z.object({
  status: z.literal("submitted"),
});
