-- A webhook event whose processing rolled back is now recorded as failed, with the error's class and
-- a message free of personal data, so a redelivery of the same event id can run it again.
ALTER TABLE "airwallex_webhook_events" ADD COLUMN "error_class" TEXT;
ALTER TABLE "airwallex_webhook_events" ADD COLUMN "error_message" TEXT;

-- Which stuck payment records an admin email has already been sent for (one row per record), so the
-- periodic check never alerts twice about the same one.
CREATE TABLE "stuck_record_alerts" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "record_id" UUID NOT NULL,
    "first_alerted_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stuck_record_alerts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "stuck_record_alerts_kind_record_id_key" ON "stuck_record_alerts"("kind", "record_id");
