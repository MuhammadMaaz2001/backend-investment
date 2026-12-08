-- Email notifications (October 26 decision): each person's email settings, and the admins' daily digest. Written by hand.

CREATE TYPE "AdminEmailDelivery" AS ENUM ('immediate', 'daily_digest');
CREATE TYPE "NotificationDigestStatus" AS ENUM ('pending', 'sent', 'failed');

-- One row per person who changed a setting; no row means the defaults (update emails on; an admin's emails at once).
CREATE TABLE "notification_preferences" (
    "user_id" UUID NOT NULL,
    "investor_updates_email" BOOLEAN NOT NULL DEFAULT true,
    "admin_email_delivery" "AdminEmailDelivery" NOT NULL DEFAULT 'immediate',
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("user_id")
);
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One digest per admin per day, listing the work emails held for it.
CREATE TABLE "notification_digests" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "digest_date" DATE NOT NULL,
    "status" "NotificationDigestStatus" NOT NULL DEFAULT 'pending',
    "item_count" INTEGER NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "sent_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "notification_digests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_digests_item_count_chk" CHECK ("item_count" > 0)
);
ALTER TABLE "notification_digests" ADD CONSTRAINT "notification_digests_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "notification_digests_one_per_day" ON "notification_digests"("user_id", "digest_date");

ALTER TABLE "notifications" ADD COLUMN "digest_id" UUID;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_digest_id_fkey"
  FOREIGN KEY ("digest_id") REFERENCES "notification_digests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_digest_is_email_chk"
  CHECK ("digest_id" IS NULL OR "channel" = 'email');

-- The digest job's lookup, and the repeat check and caps at sending.
CREATE INDEX "notifications_awaiting_digest_idx" ON "notifications"("user_id", "created_at") WHERE "status" = 'awaiting_digest';
CREATE INDEX "notifications_recent_email_idx" ON "notifications"("user_id", "type", "created_at") WHERE "channel" = 'email';
