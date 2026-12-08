-- Notifications foundation (Slice 3, section 6.1) — the `notifications` table existed but was
-- never written to by any code path. This adds delivery-tracking columns so a BullMQ dispatch
-- job can record whether/how many times it tried, and can tell "already sent" from "still
-- pending" without a second table — the idempotency check the dispatch job relies on before
-- ever calling the mailer.
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history. Zero existing rows in
-- `notifications` at the time of writing (confirmed via a direct count before writing this),
-- so `updated_at` can be added NOT NULL with no backfill needed.

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('pending', 'sent', 'failed');

-- AlterTable
ALTER TABLE "notifications"
  ADD COLUMN "status" "NotificationStatus" NOT NULL DEFAULT 'pending',
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_error" TEXT,
  ADD COLUMN "sent_at" TIMESTAMP(3),
  ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL DEFAULT now();

ALTER TABLE "notifications" ALTER COLUMN "updated_at" DROP DEFAULT;
