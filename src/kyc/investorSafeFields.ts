/**
 * The single source of truth for what an investor is allowed to see of a `kyc_profiles` /
 * `kyc_documents` row — an ALLOWLIST, not a denylist.
 *
 * Why the change (see CLAUDE.md's investor-safe allowlist entry): the previous
 * implementation built the investor-facing shape by destructuring OUT a fixed list of
 * admin-only fields (riskScore/riskLevel/reviewedBy, later suggestedRiskLevel/
 * riskLevelOverridden). That denylist was correct at every point it was updated, but it fails
 * open — a brand new column added to `kyc_profiles`/`kyc_documents` in the future reaches
 * investors by default unless someone remembers to add it here too. An allowlist fails
 * closed: a new column simply isn't picked, with zero action required to stay safe.
 *
 * Both `kyc/service.ts` (the actual runtime projection) and `openapi/entities.ts` (the
 * documented investor-facing entity) import this same array, so the contract and the
 * enforcement can't drift apart. `tests/kyc/investor-safe-fields.test.ts` asserts the real
 * HTTP response never contains a key outside these lists.
 */
export const INVESTOR_SAFE_PROFILE_FIELDS = [
  "id",
  "investorId",
  "kycType",
  "status",
  "currentStep",
  "fullLegalName",
  "dateOfBirth",
  "nationality",
  "countryOfResidence",
  "countryOfCitizenship",
  "expectedInvestmentAmount",
  "isPep",
  "pepDetails",
  "actingOnBehalf",
  "taxId",
  "fatcaCrsSubmitted",
  "declarationAccepted",
  "declarationAcceptedAt",
  "heardAboutUs",
  "lastReviewedAt",
  // `notes` (kyc_profiles.notes — a single mirror of the most recent decision's reason) is
  // deliberately EXCLUDED as of this pass: investor-web now reads decision notes exclusively
  // from `reviews[]` (kyc_reviews.notes, one row per decision — see kyc/service.ts's
  // getMyKyc), which is the correct place for it (a per-decision history, not a single
  // latest-value mirror that a later reject/more_info decision would silently overwrite
  // underneath an investor still looking at an older screen). Removing it here has no effect
  // on that path — reviews[] never read this field.
  "submittedAt",
  "approvedAt",
  "updatedAt",
] as const;

export const INVESTOR_SAFE_DOCUMENT_FIELDS = [
  "id",
  "kycProfileId",
  "ownerType",
  "ownerId",
  "documentType",
  "category",
  "fileUrl",
  "status",
  "rejectionReason",
  "uploadedAt",
  "verifiedAt",
  "expiryDate",
  // `notes` deliberately excluded — admin-internal scratch space, see kyc/service.ts.
] as const;

/**
 * The KYC statuses an investor (or an agent) may read. `awaiting_second_approval` is compliance's internal step between a High-risk case's
 * first approver and its second (kyc/approval.ts): it is never shown, and reads as under_review. Used by the investor projection and its
 * OpenAPI enum, so the contract never lists it either.
 */
export const INVESTOR_KYC_STATUSES = ["draft", "submitted", "under_review", "approved", "rejected", "more_info_requested"] as const;
export type InvestorKycStatus = (typeof INVESTOR_KYC_STATUSES)[number];
export function investorKycStatus<S extends string>(status: S): Exclude<S, "awaiting_second_approval"> | "under_review" {
  return (status === "awaiting_second_approval" ? "under_review" : status) as Exclude<S, "awaiting_second_approval"> | "under_review";
}
