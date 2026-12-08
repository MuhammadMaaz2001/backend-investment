-- Screening safety net, editable screening results, and risk level (see CLAUDE.md).
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history.

-- Beneficial owners could not be screened at all before this — the enum only had
-- applicant/director/ubo. Not referenced anywhere else in this same migration, so this is
-- safe to run inside Prisma's per-migration transaction on Postgres 12+.
ALTER TYPE "ScreeningSubjectType" ADD VALUE 'beneficial_owner';

-- kyc_profiles: riskLevel becomes the EFFECTIVE level (suggestion, or an admin override of
-- it); suggestedRiskLevel is the system's own computed suggestion, kept separately so an
-- override never destroys what the system actually suggested.
ALTER TABLE "kyc_profiles" ADD COLUMN "suggested_risk_level" "RiskLevel";
ALTER TABLE "kyc_profiles" ADD COLUMN "risk_level_overridden" BOOLEAN NOT NULL DEFAULT false;

-- kyc_reviews: internal-only justification for approving a High-risk case. Separate column
-- from `notes` (investor-visible) — never exposed on any investor-facing entity.
ALTER TABLE "kyc_reviews" ADD COLUMN "high_risk_justification" TEXT;

-- History for the "change a result" capability — the ScreeningResult row itself is updated
-- in place, but every change is recorded here first: previous value, new value, who, when,
-- why. Nothing is ever overwritten without a corresponding row here.
CREATE TABLE "screening_result_changes" (
    "id" UUID NOT NULL,
    "screening_result_id" UUID NOT NULL,
    "previous_result" "ScreeningResultValue" NOT NULL,
    "new_result" "ScreeningResultValue" NOT NULL,
    "reason" TEXT NOT NULL,
    "changed_by" UUID NOT NULL,
    "changed_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "screening_result_changes_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "screening_result_changes" ADD CONSTRAINT "screening_result_changes_screening_result_id_fkey" FOREIGN KEY ("screening_result_id") REFERENCES "screening_results"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- History for admin risk-level overrides — the suggestion at the time, previous effective
-- level, new level, who, when, why (reason mandatory only when lowering below the
-- suggestion — enforced in application code, not a DB constraint).
CREATE TABLE "risk_level_overrides" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "suggested_level" "RiskLevel" NOT NULL,
    "previous_level" "RiskLevel",
    "new_level" "RiskLevel" NOT NULL,
    "reason" TEXT,
    "overridden_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "risk_level_overrides_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "risk_level_overrides" ADD CONSTRAINT "risk_level_overrides_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
