-- Durable milestone history for the investor-facing "track history" timeline. Decision events
-- (approve/reject/request_more_info) already live in kyc_reviews with a real timestamp; this
-- table covers the milestones that had no durable timestamp anywhere before this change:
-- submitted-before-a-resubmission, the first-open (submitted -> under_review) transition, and
-- restart-after-rejection. Purely additive — no existing table is touched, no backfill: cases
-- that transitioned before this migration simply have no events prior to it.
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history.

-- CreateEnum
CREATE TYPE "KycEventType" AS ENUM ('submitted', 'resubmitted', 'under_review', 'restarted');

-- CreateTable
CREATE TABLE "kyc_events" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "type" "KycEventType" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kyc_events_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "kyc_events" ADD CONSTRAINT "kyc_events_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
