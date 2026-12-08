-- Two-person approval of a High-risk KYC case, re-screening flags, and append-only KYC history.

-- The case names the kyc:approve_high_risk request its first approver raised. Deferred, so the case can
-- name the request's pre-assigned id before the request row is written in the same transaction.
ALTER TABLE "kyc_profiles" ADD COLUMN "pending_approval_request_id" UUID;
ALTER TABLE "kyc_profiles" ADD CONSTRAINT "kyc_profiles_pending_approval_request_id_fkey"
  FOREIGN KEY ("pending_approval_request_id") REFERENCES "approval_requests"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "kyc_profiles" ADD CONSTRAINT "kyc_profiles_awaiting_has_request_chk"
  CHECK ("status" <> 'awaiting_second_approval' OR "pending_approval_request_id" IS NOT NULL);

-- The investor's own copy of the status never carries the internal step (they read it as under_review).
ALTER TABLE "investor_profiles" ADD CONSTRAINT "investor_profiles_kyc_status_not_internal_chk"
  CHECK ("kyc_status" IS DISTINCT FROM 'awaiting_second_approval');

-- At most one pending second approval per case.
CREATE UNIQUE INDEX "approval_requests_one_pending_kyc_high_risk"
  ON "approval_requests" ("entity_id")
  WHERE "entity_type" = 'kyc' AND "action" = 'approve_high_risk' AND "status" = 'pending';

-- Who confirmed a two-person approval: never the first approver.
ALTER TABLE "kyc_reviews" ADD COLUMN "approval_request_id" UUID;
ALTER TABLE "kyc_reviews" ADD COLUMN "confirmed_by" UUID;
ALTER TABLE "kyc_reviews" ADD COLUMN "confirmed_at" TIMESTAMP(3);
ALTER TABLE "kyc_reviews" ADD CONSTRAINT "kyc_reviews_approval_request_id_fkey"
  FOREIGN KEY ("approval_request_id") REFERENCES "approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kyc_reviews" ADD CONSTRAINT "kyc_reviews_two_people_chk"
  CHECK ("confirmed_by" IS NULL OR "confirmed_by" <> "reviewer");
ALTER TABLE "kyc_reviews" ADD CONSTRAINT "kyc_reviews_confirmation_pair_chk"
  CHECK (("confirmed_by" IS NULL) = ("confirmed_at" IS NULL));
ALTER TABLE "kyc_reviews" ADD CONSTRAINT "kyc_reviews_confirmation_is_approval_chk"
  CHECK ("confirmed_by" IS NULL OR ("decision" = 'approve' AND "approval_request_id" IS NOT NULL));

-- Re-screening: one row per person on a case who must be screened again. Never updated or cleared: a flag
-- is satisfied by a sanctions and a PEP screening of that person recorded after it.
CREATE TYPE "KycRescreenReason" AS ENUM ('party_details_corrected', 'confirmed_match_after_approval');

CREATE TABLE "kyc_rescreen_flags" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "subject_type" "ScreeningSubjectType" NOT NULL,
    "subject_id" UUID,
    "reason" "KycRescreenReason" NOT NULL,
    "fields" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "screening_result_id" UUID,
    "raised_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kyc_rescreen_flags_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kyc_rescreen_flags_subject_chk"
      CHECK (("subject_type" = 'applicant') = ("subject_id" IS NULL)),
    CONSTRAINT "kyc_rescreen_flags_reason_chk"
      CHECK (
        ("reason" = 'party_details_corrected' AND cardinality("fields") > 0 AND "screening_result_id" IS NULL)
        OR ("reason" = 'confirmed_match_after_approval' AND "screening_result_id" IS NOT NULL AND cardinality("fields") = 0)
      )
);

CREATE INDEX "kyc_rescreen_flags_kyc_profile_id_idx" ON "kyc_rescreen_flags"("kyc_profile_id");

ALTER TABLE "kyc_rescreen_flags" ADD CONSTRAINT "kyc_rescreen_flags_kyc_profile_id_fkey"
  FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kyc_rescreen_flags" ADD CONSTRAINT "kyc_rescreen_flags_screening_result_id_fkey"
  FOREIGN KEY ("screening_result_id") REFERENCES "screening_results"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- KYC history is append-only: a review, a screening change, a risk override and a re-screen flag are
-- never edited or deleted.
CREATE FUNCTION refuse_kyc_history_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: KYC history is never edited or deleted', TG_TABLE_NAME;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER kyc_reviews_append_only
  BEFORE UPDATE OR DELETE ON "kyc_reviews"
  FOR EACH ROW EXECUTE FUNCTION refuse_kyc_history_change();

CREATE TRIGGER screening_result_changes_append_only
  BEFORE UPDATE OR DELETE ON "screening_result_changes"
  FOR EACH ROW EXECUTE FUNCTION refuse_kyc_history_change();

CREATE TRIGGER risk_level_overrides_append_only
  BEFORE UPDATE OR DELETE ON "risk_level_overrides"
  FOR EACH ROW EXECUTE FUNCTION refuse_kyc_history_change();

CREATE TRIGGER kyc_rescreen_flags_append_only
  BEFORE UPDATE OR DELETE ON "kyc_rescreen_flags"
  FOR EACH ROW EXECUTE FUNCTION refuse_kyc_history_change();
