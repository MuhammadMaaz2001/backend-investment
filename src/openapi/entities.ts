/**
 * Zod schemas mirroring what the DB rows actually look like once `res.json()` serializes
 * them (Prisma `Decimal` → string via its own `toJSON()`, `Date` → ISO string) — used only to
 * describe RESPONSE shapes in the OpenAPI doc (src/openapi/document.ts). These are additive:
 * they don't validate anything at runtime and don't change how any existing request schema
 * behaves. Field names/nullability are copied 1:1 from prisma/schema.prisma.
 */
import { z } from "zod";
import { actorEntity } from "../lib/actors";
import {
  KycDecision,
  KycDocCategory,
  KycDocOwnerType,
  KycDocumentStatus,
  KycDocumentType,
  KycEventType,
  KycProfileStatus,
  KycStep,
  KycType,
  RiskLevel,
  ScreeningResultValue,
  ScreeningSubjectType,
  ScreeningType,
  SourceOfFundsType,
} from "../generated/prisma/client";
import { INVESTOR_KYC_STATUSES, INVESTOR_SAFE_DOCUMENT_FIELDS, INVESTOR_SAFE_PROFILE_FIELDS } from "../kyc/investorSafeFields";

const enumOf = <T extends Record<string, string>>(e: T) =>
  z.enum(Object.values(e) as [T[keyof T], ...T[keyof T][]]);

// Builds a zod `.pick()` mask from one of the shared allowlist arrays in
// kyc/investorSafeFields.ts, so the OpenAPI-documented investor-facing shape can never drift
// from the array kyc/service.ts actually enforces at runtime — one array, two consumers.
function pickMask<K extends readonly string[]>(fields: K): { [P in K[number]]: true } {
  return Object.fromEntries(fields.map((f) => [f, true])) as { [P in K[number]]: true };
}

const uuid = () => z.string().uuid();
const dateTime = () => z.string().meta({ description: "ISO 8601 timestamp" });
const decimalString = () => z.string().meta({ description: "Decimal amount, serialized as a string" });

export const kycProfileEntity = z
  .object({
    id: uuid(),
    investorId: uuid(),
    kycType: enumOf(KycType).nullable(),
    status: enumOf(KycProfileStatus),
    currentStep: enumOf(KycStep).nullable(),
    fullLegalName: z.string().nullable(),
    dateOfBirth: dateTime().nullable(),
    nationality: z.string().nullable(),
    countryOfResidence: z.string().nullable(),
    countryOfCitizenship: z.string().nullable(),
    expectedInvestmentAmount: decimalString().nullable(),
    isPep: z.boolean(),
    pepDetails: z.string().nullable(),
    actingOnBehalf: z.boolean(),
    taxId: z.string().nullable(),
    fatcaCrsSubmitted: z.boolean(),
    declarationAccepted: z.boolean(),
    declarationAcceptedAt: dateTime().nullable(),
    heardAboutUs: z.string().nullable(),
    riskScore: z.number().int().nullable(),
    riskLevel: enumOf(RiskLevel).nullable().meta({ description: "Effective level — the suggestion, or an admin override of it" }),
    suggestedRiskLevel: enumOf(RiskLevel).nullable().meta({ description: "The system's own computed suggestion, always current" }),
    riskLevelOverridden: z.boolean().meta({ description: "True if riskLevel is a manual override rather than the suggestion" }),
    lastReviewedAt: dateTime().nullable(),
    reviewedBy: actorEntity.nullable(),
    notes: z.string().nullable(),
    submittedAt: dateTime().nullable(),
    approvedAt: dateTime().nullable(),
    updatedAt: dateTime(),
  })
  .meta({ id: "KycProfile" });

export const kycIndividualDetailsEntity = z
  .object({
    id: uuid(),
    kycProfileId: uuid(),
    fatherOrHusbandName: z.string().nullable(),
    residentialAddress: z.string().nullable(),
    occupation: z.string().nullable(),
    employerName: z.string().nullable(),
  })
  .meta({ id: "KycIndividualDetails" });

export const companyKycEntity = z
  .object({
    id: uuid(),
    kycProfileId: uuid(),
    companyName: z.string().nullable(),
    regNumber: z.string().nullable(),
    jurisdiction: z.string().nullable(),
    incorporationDate: dateTime().nullable(),
    natureOfBusiness: z.string().nullable(),
    registeredAddress: z.string().nullable(),
    taxId: z.string().nullable(),
    bankDetails: z.record(z.string(), z.unknown()).nullable(),
  })
  .meta({ id: "CompanyKyc" });

export const companyDirectorEntity = z
  .object({
    id: uuid(),
    companyKycId: uuid(),
    fullName: z.string(),
    nationality: z.string().nullable(),
    designation: z.string().nullable(),
    isAuthorizedSignatory: z.boolean(),
    kycDocumentId: uuid().nullable(),
    addressDocumentId: uuid().nullable(),
  })
  .meta({ id: "CompanyDirector" });

export const uboRecordEntity = z
  .object({
    id: uuid(),
    companyKycId: uuid(),
    fullName: z.string(),
    nationality: z.string().nullable(),
    ownershipPercentage: decimalString().nullable(),
    isPep: z.boolean(),
    kycDocumentId: uuid().nullable(),
  })
  .meta({ id: "UboRecord" });

export const beneficialOwnerEntity = z
  .object({
    id: uuid(),
    kycProfileId: uuid(),
    fullName: z.string(),
    nationality: z.string().nullable(),
    relationship: z.string().nullable(),
    kycDocumentId: uuid().nullable(),
  })
  .meta({ id: "BeneficialOwner" });

export const kycDocumentEntity = z
  .object({
    id: uuid(),
    kycProfileId: uuid(),
    ownerType: enumOf(KycDocOwnerType),
    ownerId: uuid(),
    documentType: enumOf(KycDocumentType),
    category: enumOf(KycDocCategory),
    fileUrl: z.string().meta({ description: "S3 object key, not a public URL" }),
    status: enumOf(KycDocumentStatus),
    rejectionReason: z.string().nullable(),
    uploadedAt: dateTime(),
    verifiedAt: dateTime().nullable(),
    expiryDate: dateTime().nullable(),
    notes: z.string().nullable(),
    supersededById: uuid().nullable().meta({ description: "The newer document that replaced this one through a fulfilled document request; null while it is current. A superseded document no longer counts for expiry (alerts, the queue's expiring filter, the KYC report, approval blockers)." }),
  })
  .meta({ id: "KycDocument" });

// Admin reads only (the case view and the document update): whether the document has expired, worked out from today (kyc/documentExpiry.ts).
export const kycDocumentAdminEntity = kycDocumentEntity
  .extend({
    expired: z.boolean().meta({ description: "True from the expiry date itself onwards (the day it expires counts as expired, as the expiry alerts count it). False without an expiry date." }),
    daysUntilExpiry: z.number().int().nullable().meta({ description: "Whole days from today (UTC) to the expiry date: 0 on the day itself, negative once passed. Null without an expiry date." }),
    supersededByTitle: z.string().nullable().meta({ description: 'The replacing document named for a person, e.g. "Passport, uploaded 28 October 2026"; null while this one is current.' }),
  })
  .meta({ id: "KycDocumentAdmin" });

// C2 only — admin's case view attaches a fresh pre-signed GET url per document
export const kycDocumentWithViewUrlEntity = kycDocumentAdminEntity
  .extend({
    viewUrl: z.string().meta({ description: "Pre-signed S3 GET url, short-lived" }),
  })
  .meta({ id: "KycDocumentWithViewUrl" });

// Investor-safe projection of KycDocument — every investor-facing endpoint that returns a
// document row (B1's documents[], B6's register response) uses this instead of the raw row.
// `notes` is the one field omitted — see toInvestorSafeDocument in kyc/service.ts for the
// classification: an admin-internal free-text field distinct from `rejectionReason` (which IS
// investor-facing), never written anywhere in this codebase today. Every other column
// (status, rejectionReason, uploadedAt, verifiedAt, expiryDate, fileUrl, category,
// documentType, ownerType/ownerId) is investor-owned data with no admin-only meaning.
export const kycDocumentInvestorEntity = kycDocumentEntity
  .pick(pickMask(INVESTOR_SAFE_DOCUMENT_FIELDS))
  .meta({ id: "KycDocumentInvestor" });

export const sourceOfFundsEntity = z
  .object({
    id: uuid(),
    kycProfileId: uuid(),
    primarySource: enumOf(SourceOfFundsType),
    sourceOfWealth: z.string().nullable(),
    annualIncome: decimalString().nullable(),
    currency: z.string().nullable(),
    explanation: z.string().nullable(),
    createdAt: dateTime(),
  })
  .meta({ id: "SourceOfFunds" });

export const screeningResultEntity = z
  .object({
    id: uuid(),
    kycProfileId: uuid(),
    subjectType: enumOf(ScreeningSubjectType),
    subjectId: uuid().nullable(),
    screeningType: enumOf(ScreeningType),
    provider: z.string(),
    result: enumOf(ScreeningResultValue),
    matchDetails: z.record(z.string(), z.unknown()).nullable(),
    reviewedBy: actorEntity.nullable(),
    reviewedAt: dateTime().nullable(),
    createdAt: dateTime(),
  })
  .meta({ id: "ScreeningResult" });

// History row for the "change a result" capability (C3b) — see CLAUDE.md.
export const screeningResultChangeEntity = z
  .object({
    id: uuid(),
    screeningResultId: uuid(),
    previousResult: enumOf(ScreeningResultValue),
    newResult: enumOf(ScreeningResultValue),
    reason: z.string(),
    changedBy: actorEntity,
    changedAt: dateTime(),
  })
  .meta({ id: "ScreeningResultChange" });

// C2 only — admin's case view attaches whose result each row is (subjectLabel, resolved from
// the case's own directors/UBOs/beneficial owners/applicant name), whether it's the currently
// EFFECTIVE result for that subject+screeningType (most recent by createdAt), and its full
// change history (never lost — see screeningResultChangeEntity).
export const screeningResultWithContextEntity = screeningResultEntity
  .extend({
    subjectLabel: z.string(),
    isEffective: z.boolean(),
    changes: z.array(screeningResultChangeEntity),
  })
  .meta({ id: "ScreeningResultWithContext" });

// History row for an admin risk-level override (section 4) — see CLAUDE.md.
export const riskLevelOverrideEntity = z
  .object({
    id: uuid(),
    kycProfileId: uuid(),
    suggestedLevel: enumOf(RiskLevel),
    previousLevel: enumOf(RiskLevel).nullable(),
    newLevel: enumOf(RiskLevel),
    reason: z.string().nullable(),
    overriddenBy: actorEntity,
    createdAt: dateTime(),
  })
  .meta({ id: "RiskLevelOverride" });

export const kycReviewEntity = z
  .object({
    id: uuid(),
    kycProfileId: uuid(),
    reviewer: actorEntity,
    decision: enumOf(KycDecision),
    notes: z.string().nullable(),
    requestedDocs: z.unknown().nullable(),
    // Internal-only — never appears on kycReviewInvestorEntity. Only ever non-null for an
    // approve decision made while the case's effective risk level was High.
    highRiskJustification: z.string().nullable(),
    createdAt: dateTime(),
    // A High-risk approval made by two people: `reviewer` approved first; `confirmedBy` (never the reviewer) confirmed it through the
    // kyc:approve_high_risk request. Null for every other decision, and for the super admin approving alone.
    approvalRequestId: uuid().nullable(),
    confirmedBy: actorEntity.nullable(),
    confirmedAt: dateTime().nullable(),
  })
  .meta({ id: "KycReview" });

// Investor-safe projection of KycProfile — GET /kyc/me and the other investor-facing KYC
// endpoints (B2/B3/B11) that echo the profile back must never expose riskScore/riskLevel
// (screening/risk data) or reviewedBy (admin identity), per product decision: investors see
// each decision and its written reason, never who reviewed it or how it was risk-scored.
export const kycProfileInvestorEntity = kycProfileEntity
  .pick(pickMask(INVESTOR_SAFE_PROFILE_FIELDS))
  // Compliance's internal "awaiting second approval" step reads as under_review (kyc/investorSafeFields.ts).
  .extend({ status: z.enum(INVESTOR_KYC_STATUSES) })
  .meta({ id: "KycProfileInvestor" });

// Investor-safe projection of KycReview — same reasoning as above, plus `id`/`kycProfileId`
// (internal identifiers with no investor-facing purpose) and `requestedDocs` (the investor
// already sees the effect of a document being flagged via that document's own status/
// rejectionReason in the `documents[]` array — no reason to also expose the admin's raw
// requestedDocs payload here).
export const kycReviewInvestorEntity = z
  .object({
    decision: enumOf(KycDecision),
    notes: z.string().nullable(),
    createdAt: dateTime(),
  })
  .meta({ id: "KycReviewInvestor" });

// Milestone log entry (kyc_events — submitted/resubmitted/under_review/restarted). Same
// {type, createdAt}-only shape for both investor (GET /kyc/me) and admin (C2 case detail)
// responses — the underlying kyc_events row has no reviewer/admin-only column to begin with
// (only C2's under_review write happens to have an admin actor in the request context at all,
// and it's deliberately not persisted onto the row), so there's no asymmetric information to
// split into separate investor/admin entities the way KycReview needed.
export const kycEventEntity = z
  .object({
    type: enumOf(KycEventType),
    createdAt: dateTime(),
  })
  .meta({ id: "KycEvent" });

// The API's central error envelope (errors/errorHandler.ts) — shared across every endpoint's
// non-2xx responses.
export const errorEnvelopeEntity = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  })
  .meta({ id: "Error" });
