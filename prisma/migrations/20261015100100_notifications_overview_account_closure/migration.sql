-- Slice 7.1 notifications, the investor dashboard overview panel and account closure requests.
-- Prisma's schema has no syntax for partial indexes, CHECK constraints or triggers, so they exist only here
-- (schema.prisma points at this file).

-- ============================================================ in-app notifications
-- The investor's/admin's bell: newest first per user, and the unread count. Both only ever read in_app rows.
CREATE INDEX "notifications_in_app_user_created_idx" ON "notifications" ("user_id", "created_at" DESC, "id" DESC) WHERE "channel" = 'in_app';
CREATE INDEX "notifications_in_app_unread_idx" ON "notifications" ("user_id") WHERE "channel" = 'in_app' AND "read" = false;

-- ============================================================ dashboard overview (one row, ever)
CREATE TABLE "dashboard_overview" (
  "id" BOOLEAN NOT NULL DEFAULT true,
  "title" TEXT NOT NULL,
  "body_html" TEXT NOT NULL,
  "image_key" TEXT,
  "updated_by" UUID NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "dashboard_overview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dashboard_overview_single_row_chk" CHECK ("id" = true)
);

-- ============================================================ account closure requests
CREATE TYPE "AccountClosureStatus" AS ENUM ('pending', 'approved', 'rejected', 'cancelled');

CREATE TABLE "account_closure_requests" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "status" "AccountClosureStatus" NOT NULL DEFAULT 'pending',
  "reason" TEXT,
  "requested_at" TIMESTAMP(3) NOT NULL,
  "decided_by" UUID,
  "decided_at" TIMESTAMP(3),
  "decision_reason" TEXT,
  "cancelled_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "account_closure_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "account_closure_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  -- The decision columns are set exactly when the status says so; a rejection always carries the reason the investor is shown.
  CONSTRAINT "account_closure_requests_state_chk" CHECK (
    ("status" = 'pending'   AND "decided_by" IS NULL     AND "decided_at" IS NULL     AND "cancelled_at" IS NULL     AND "decision_reason" IS NULL)
    OR ("status" = 'approved'  AND "decided_by" IS NOT NULL AND "decided_at" IS NOT NULL AND "cancelled_at" IS NULL)
    OR ("status" = 'rejected'  AND "decided_by" IS NOT NULL AND "decided_at" IS NOT NULL AND "cancelled_at" IS NULL AND length(btrim("decision_reason")) > 0)
    OR ("status" = 'cancelled' AND "cancelled_at" IS NOT NULL AND "decided_by" IS NULL   AND "decided_at" IS NULL       AND "decision_reason" IS NULL)
  )
);
CREATE INDEX "account_closure_requests_status_requested_at_idx" ON "account_closure_requests" ("status", "requested_at");
CREATE INDEX "account_closure_requests_user_id_idx" ON "account_closure_requests" ("user_id");
-- One live request per account: asking twice is the same request.
CREATE UNIQUE INDEX "account_closure_requests_one_pending_idx" ON "account_closure_requests" ("user_id") WHERE "status" = 'pending';

-- A request that is no longer pending (approved, rejected, cancelled) is a record and never changes again.
CREATE FUNCTION "account_closure_requests_final"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" <> 'pending' THEN
    RAISE EXCEPTION 'A closure request that has been decided or cancelled cannot be changed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "account_closure_requests_final_trg" BEFORE UPDATE ON "account_closure_requests"
  FOR EACH ROW EXECUTE FUNCTION "account_closure_requests_final"();
