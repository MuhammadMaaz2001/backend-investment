import { z } from "zod";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import {
  KycDecision,
  KycType,
  RiskLevel,
  ScreeningResultValue,
  ScreeningSubjectType,
  ScreeningType,
} from "../generated/prisma/client";
import {
  beneficialOwnerEntity,
  companyDirectorEntity,
  companyKycEntity,
  kycDocumentAdminEntity,
  kycDocumentWithViewUrlEntity,
  kycEventEntity,
  kycIndividualDetailsEntity,
  kycProfileEntity,
  kycReviewEntity,
  riskLevelOverrideEntity,
  screeningResultChangeEntity,
  screeningResultEntity,
  screeningResultWithContextEntity,
  sourceOfFundsEntity,
  uboRecordEntity,
} from "../openapi/entities";

const riskLevelEnum = z.enum(Object.values(RiskLevel) as [RiskLevel, ...RiskLevel[]]);
const screeningSubjectTypeEnum = z.enum(
  Object.values(ScreeningSubjectType) as [ScreeningSubjectType, ...ScreeningSubjectType[]],
);
const screeningTypeEnum = z.enum(Object.values(ScreeningType) as [ScreeningType, ...ScreeningType[]]);
const screeningResultEnum = z.enum(
  Object.values(ScreeningResultValue) as [ScreeningResultValue, ...ScreeningResultValue[]],
);
const kycDecisionEnum = z.enum(Object.values(KycDecision) as [KycDecision, ...KycDecision[]]);

// C1 — post-spec revision, reverted (see CLAUDE.md): the queue briefly expanded to every
// registered investor (LEFT JOIN kyc_profiles, `pending` meaning "no row or draft"). Per
// updated product direction that's reverted — back to kyc_profiles-based, investors who never
// touched the wizard don't appear here at all. `draft` stays excluded (never submitted, not a
// real case). `pending` is now a display rename of the real `submitted` status — a genuinely
// distinct bucket from `under_review`, which now specifically means an admin has opened the
// case (see adminService.ts's getCase/C2). See adminService.ts's getQueue and CLAUDE.md.
const QUEUE_STATUSES = ["pending", "under_review", "awaiting_second_approval", "more_info_requested", "approved", "rejected"] as const;

export const queueQuerySchema = z.object({
  status: optionalString(z.enum(QUEUE_STATUSES)),
  riskLevel: optionalString(riskLevelEnum),
  // "true" = only cases an admin still has to act on: pending (submitted) and under_review. Narrows a
  // status filter further, so any other status matches nothing. The admin dashboard's count links here.
  awaitingReview: optionalString(z.literal("true")),
  // "true" = only cases with an identity or company document (not rejected) that expires within 30 days or has expired
  // (kyc/documentExpiry.ts, the same window the daily expiry alerts use). Combines with the other filters.
  documentsExpiring: optionalString(z.literal("true")),
  // "true" = only cases with a re-screen flag still waiting for a sanctions AND a PEP screening of that person recorded after it (the row's
  // `rescreenRequired`; screening.ts's pendingRescreenFlags). Combines with the other filters.
  rescreenRequired: optionalString(z.literal("true")),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type QueueQueryInput = z.infer<typeof queueQuerySchema>;

export const kycIdParamSchema = z.object({
  kycId: z.string().uuid(),
});

// C3
export const screeningSchema = z.object({
  subjectType: screeningSubjectTypeEnum,
  subjectId: optionalString(z.string().uuid()),
  screeningType: screeningTypeEnum,
  result: screeningResultEnum,
  matchDetails: z.record(z.string(), z.unknown()).optional(),
});
export type ScreeningInput = z.infer<typeof screeningSchema>;

// C4
const requestedDocSchema = z.object({
  documentId: z.string().uuid(),
  reason: optionalString(z.string().max(500)),
});

export const decisionSchema = z.object({
  decision: kycDecisionEnum,
  notes: z.string().min(1).max(2000),
  requestedDocs: z.array(requestedDocSchema).optional(),
  // Section 5 — required (service-level, not here: the schema can't see the case's current
  // risk level) only when decision="approve" and the case's effective risk level is High.
  // Stored separately from `notes` (kyc_reviews.high_risk_justification) and never
  // investor-facing.
  highRiskJustification: optionalString(z.string().min(1).max(2000)),
});
export type DecisionInput = z.infer<typeof decisionSchema>;

// C5 — manual per-document status update. rejectionReason required when status="rejected"
// (mirrors the underlying model: kyc_documents.rejection_reason is only ever meaningful
// alongside status=rejected), ignored/not needed for "verified".
export const documentIdParamSchema = z.object({
  kycId: z.string().uuid(),
  documentId: z.string().uuid(),
});

// expiryDate (optional): the document's expiry date, recorded when verifying it or later to correct it (null clears it). Only a verified
// document carries one (the service refuses one on a document that is not, or will not be, verified). A changed date is a new key for
// the daily expiry alerts (kyc/expiryAlerts.ts), so it is alerted again.
const expiryDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be a date such as 2030-05-31")
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), "Must be a real date");

export const updateDocumentStatusSchema = z
  .object({
    status: optionalString(z.enum(["verified", "rejected"])),
    rejectionReason: optionalString(z.string().max(500)),
    expiryDate: optionalString(expiryDay.nullable()).meta({ description: "The document's expiry date (YYYY-MM-DD), or null to clear it. Only on a verified document (or one this request verifies)." }),
  })
  .refine((d) => d.status !== undefined || d.expiryDate !== undefined, {
    message: "Send a status, an expiry date, or both",
    path: ["status"],
  })
  .refine((d) => d.status !== "rejected" || !!d.rejectionReason, {
    message: "rejectionReason is required when status is \"rejected\"",
    path: ["rejectionReason"],
  })
  .refine((d) => d.status !== "rejected" || d.expiryDate === undefined, {
    message: "An expiry date is recorded only on a verified document",
    path: ["expiryDate"],
  });
export type UpdateDocumentStatusInput = z.infer<typeof updateDocumentStatusSchema>;

// C3b — change an existing screening result. Only potential_match->clear,
// potential_match->confirmed_match, and confirmed_match->clear are allowed (checked in the
// service against the row's CURRENT value, since that's not something zod alone can see);
// `clear` has no outgoing transition here. `reason` is mandatory — a written reason, never
// optional, so an empty/omitted value fails validation rather than silently defaulting.
export const screeningResultIdParamSchema = z.object({
  kycId: z.string().uuid(),
  screeningResultId: z.string().uuid(),
});

export const changeScreeningResultSchema = z.object({
  result: z.enum([ScreeningResultValue.clear, ScreeningResultValue.confirmed_match]),
  reason: z.string().min(1).max(1000),
});
export type ChangeScreeningResultInput = z.infer<typeof changeScreeningResultSchema>;

// Section 4 — override the effective risk level. `reason` is optional at the schema layer
// (whether it's required depends on the case's current suggested level, a service-level
// fact — see adminService.overrideRiskLevel): raising needs no reason, lowering below the
// suggestion does.
export const riskLevelOverrideSchema = z.object({
  level: riskLevelEnum,
  reason: optionalString(z.string().min(1).max(1000)),
});
export type RiskLevelOverrideInput = z.infer<typeof riskLevelOverrideSchema>;

// --- Response shapes (openapi/document.ts only — not used for request validation) ---

// C1 — kycId reverted to non-nullable: every row in this kyc_profiles-based query has a real
// kycId again, now that investors with no kyc_profiles row don't appear here at all.
const queueItemSchema = z.object({
  kycId: z.string().uuid(),
  investorName: z.string(),
  email: z.string(),
  kycType: z.enum(Object.values(KycType) as [KycType, ...KycType[]]).nullable(),
  status: z.enum(QUEUE_STATUSES),
  submittedAt: z.string().nullable(),
  riskScore: z.number().int().nullable(),
  // Screening safety net addition (section 6) — riskLevel is the case's EFFECTIVE level
  // (filterable via ?riskLevel=, already the case before this addition — that filter always
  // read the same raw column). hasPendingReview/hasBlock let admin-web flag risky cases in
  // the queue without opening each one: true if any subject's effective screening result is
  // potential_match / confirmed_match, respectively (any screening type) — a broader signal
  // than the approval safety net's specific sanctions-confirmed_match block rule.
  riskLevel: riskLevelEnum.nullable(),
  // screeningCount — count of effective (most-recent-per-subject+type) screening results
  // recorded for this case. riskLevel/hasPendingReview/hasBlock all read false/false/false
  // for both "never screened" and "screened, everything clear" — screeningCount is what
  // actually distinguishes the two: 0 means no screening has been recorded at all, >0 with
  // both flags false means it's been screened and every result currently reads clear.
  screeningCount: z.number().int(),
  hasPendingReview: z.boolean(),
  hasBlock: z.boolean(),
  rescreenRequired: z.boolean().meta({ description: "True while someone on the case must be screened again (a corrected name or identity detail, or a confirmed match after approval) and has no newer sanctions and PEP screening." }),
  nameNotLatin: z.boolean().meta({ description: "True when a name stored on the case before the Latin-script rule is not in Latin script (see the case's nameScriptIssues). Nothing is changed." }),
});

export const queueResponseSchema = z.object({
  items: z.array(queueItemSchema),
  total: z.number().int(),
});

// C2 — companyKyc nests directors/uboRecords (from the Prisma `include`); directors is also
// exposed as a top-level sibling per the build spec's literal response shape, and
// beneficialOwners here is NOT merged into companyKyc (unlike B1's kyc/me shape)
const companyKycWithChildrenC2 = companyKycEntity.extend({
  directors: z.array(companyDirectorEntity),
  uboRecords: z.array(uboRecordEntity),
});

// A reason an approval is refused (kyc/screening.ts's computeApprovalBlockers).
const approvalBlockerSchema = z.object({
  subjectType: screeningSubjectTypeEnum,
  subjectId: z.string().uuid().nullable(),
  subjectLabel: z.string(),
  screeningType: screeningTypeEnum.nullable().meta({ description: "The screening concerned; null for document_expired." }),
  reason: z.enum(["missing_screening", "potential_match", "sanctions_confirmed_match", "rescreen_required", "document_expired"]).meta({
    description:
      "rescreen_required = this person was flagged for re-screening and has no sanctions or PEP screening (the type named) recorded since. document_expired = an identity or company document (not rejected) has reached its expiry date; a company's own document is filed under the applicant.",
  }),
  documentId: z.string().uuid().optional().meta({ description: "document_expired only: the expired document." }),
  message: z.string().optional().meta({ description: "document_expired only: one sentence for the reviewer naming the document and whose it is." }),
});

const rescreenFlagSchema = z.object({
  id: z.string().uuid(),
  subjectType: screeningSubjectTypeEnum,
  subjectId: z.string().uuid().nullable(),
  subjectLabel: z.string(),
  reason: z.enum(["party_details_corrected", "confirmed_match_after_approval"]).meta({
    description: "party_details_corrected = the investor changed a detail they were screened on (fields names which); confirmed_match_after_approval = a screening on the approved case became a confirmed match (screeningResultId).",
  }),
  fields: z.array(z.string()).meta({ description: "For party_details_corrected: fullName, identityDocumentType, identityDocumentNumber, nationality, taxId. Never the values." }),
  screeningResultId: z.string().uuid().nullable(),
  raisedAt: z.string(),
  pending: z.boolean(),
});

export const caseResponseSchema = z.object({
  kycProfile: kycProfileEntity,
  individualDetails: kycIndividualDetailsEntity.nullable(),
  companyKyc: companyKycWithChildrenC2.nullable(),
  directors: z.array(companyDirectorEntity),
  beneficialOwners: z.array(beneficialOwnerEntity),
  documents: z.array(kycDocumentWithViewUrlEntity),
  sourceOfFunds: sourceOfFundsEntity.nullable(),
  // Every subject this case is required to screen (section 1), for context even before any
  // result has been recorded for some of them.
  requiredSubjects: z.array(
    z.object({
      subjectType: screeningSubjectTypeEnum,
      subjectId: z.string().uuid().nullable(),
      subjectLabel: z.string(),
    }),
  ),
  screeningResults: z.array(screeningResultWithContextEntity),
  // Retrievable history for admin risk-level overrides (section 4) — see riskLevelOverrideEntity.
  riskLevelOverrides: z.array(riskLevelOverrideEntity),
  reviews: z.array(kycReviewEntity),
  // Same investor-safe {type, createdAt} shape as GET /kyc/me's events[] — see kycEventEntity.
  events: z.array(kycEventEntity),
  approvalBlockers: z.array(approvalBlockerSchema).meta({ description: "What stops an approval right now: the same list the approve decision refuses with (422 details.blockers)." }),
  rescreenFlags: z.array(rescreenFlagSchema).meta({ description: "Every re-screen flag raised on the case, oldest first. `pending` = still waiting for a sanctions and a PEP screening of that person recorded after it." }),
  pendingSecondApproval: z
    .object({
      approvalRequestId: z.string().uuid(),
      firstApprover: actorEntity.nullable(),
      raisedAt: z.string(),
      notes: z.string().nullable(),
      highRiskJustification: z.string().nullable(),
    })
    .nullable()
    .meta({ description: "Set while the case is awaiting_second_approval: the request a different compliance person confirms or rejects (POST /admin/approvals/{id}/approve or /reject), who approved first and what they wrote." }),
  nameScriptIssues: z
    .array(z.object({ field: z.string(), label: z.string(), subjectId: z.string().uuid().nullable() }))
    .meta({ description: "Names stored before the Latin-script rule that are not in Latin script: which name (label written for the admin), never its value. Nothing is changed." }),
});

// C3
export const screeningResponseSchema = z.object({
  screeningResult: screeningResultEntity,
  riskLevel: riskLevelEnum,
  suggestedRiskLevel: riskLevelEnum,
});

// C3b
export const changeScreeningResultResponseSchema = z.object({
  screeningResult: screeningResultEntity,
  change: screeningResultChangeEntity,
  riskLevel: riskLevelEnum,
  suggestedRiskLevel: riskLevelEnum,
});

// C4
export const decisionResponseSchema = z.object({
  status: z.enum(["approved", "awaiting_second_approval", "rejected", "more_info_requested"]),
  approvalRequestId: z.string().uuid().nullable().meta({ description: "Set when a High-risk case was approved: the kyc:approve_high_risk request (pending for a second person, or already approved when the super admin acted alone)." }),
});

// Risk-level override endpoint
export const riskLevelOverrideResponseSchema = z.object({
  kycProfile: kycProfileEntity,
  override: riskLevelOverrideEntity,
});

// C5
export const documentStatusResponseSchema = z.object({
  document: kycDocumentAdminEntity,
  warnings: z
    .array(z.object({ code: z.literal("DOCUMENT_ALREADY_EXPIRED"), message: z.string() }))
    .meta({ description: "Saved anyway, but worth a look: DOCUMENT_ALREADY_EXPIRED when this verify or expiry date leaves the verified document already expired. Empty otherwise." }),
});
