-- Slice 7.5 (monthly statements) and 7.6 (monthly reports).

-- ============================================================ statement batches
-- A monthly batch is built by the job; a follow_up batch issues the statements that failed or were left out of an approved batch;
-- a correction batch issues corrected versions of statements that were already published.
CREATE TYPE "StatementBatchKind"       AS ENUM ('monthly', 'follow_up', 'correction');
CREATE TYPE "StatementBatchStatus"     AS ENUM ('building', 'pending_approval', 'rejected', 'approved', 'discarded');
CREATE TYPE "StatementBatchItemStatus" AS ENUM ('generated', 'failed', 'excluded');

CREATE TABLE "statement_batches" (
  "id"                  UUID NOT NULL,
  "reference"           TEXT NOT NULL,                    -- SB-202610-1: the month and the sequence
  "kind"                "StatementBatchKind" NOT NULL,
  "period_start"        DATE NOT NULL,
  "period_end"          DATE NOT NULL,
  "sequence"            SMALLINT NOT NULL,                -- 1 for the monthly batch, then 2, 3 ... for follow-ups and corrections
  "follows_batch_id"    UUID,                             -- a follow_up names the batch whose failed/excluded investors it issues
  "status"              "StatementBatchStatus" NOT NULL DEFAULT 'building',
  "generation"          INTEGER NOT NULL DEFAULT 1,       -- +1 each time the whole batch is regenerated
  "built_by"            UUID,                             -- NULL = the monthly job
  "approval_request_id" UUID,
  "created_at"          TIMESTAMP(3) NOT NULL,
  "built_at"            TIMESTAMP(3),
  "published_at"        TIMESTAMP(3),
  "updated_at"          TIMESTAMP(3) NOT NULL,
  CONSTRAINT "statement_batches_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_built_by_fkey"
  FOREIGN KEY ("built_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_follows_fkey"
  FOREIGN KEY ("follows_batch_id") REFERENCES "statement_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_month_chk" CHECK (
  "period_start" = date_trunc('month', "period_start")::date
  AND "period_end" = (date_trunc('month', "period_start") + interval '1 month' - interval '1 day')::date
);
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_kind_chk" CHECK (
  (("kind" = 'monthly') = ("sequence" = 1))
  AND (("kind" = 'follow_up') = ("follows_batch_id" IS NOT NULL))
);
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_published_chk"
  CHECK (("status" = 'approved') = ("published_at" IS NOT NULL));
CREATE UNIQUE INDEX "statement_batches_reference_key" ON "statement_batches" ("reference");
-- One live batch per month and sequence (a discarded one does not count, so its number can be used again).
CREATE UNIQUE INDEX "statement_batches_live_key" ON "statement_batches" ("period_start", "sequence") WHERE "status" <> 'discarded';
CREATE INDEX "statement_batches_status_idx" ON "statement_batches" ("status", "period_start" DESC);

CREATE TABLE "statement_batch_items" (
  "id"                      UUID NOT NULL,
  "batch_id"                UUID NOT NULL,
  "investor_id"             UUID NOT NULL,
  "status"                  "StatementBatchItemStatus" NOT NULL,
  "statement_id"            UUID,                         -- set when generated
  "error_code"              TEXT,                         -- set when failed, e.g. UNSUPPORTED_CHARACTERS (the plain-words message is derived, never stored with a name)
  "excluded_by"             UUID,
  "excluded_reason"         TEXT,
  "supersedes_statement_id" UUID,                         -- a correction names the published statement it replaces
  "correction_reason"       TEXT,                         -- internal; never printed on the statement or sent to the investor
  "notified_at"             TIMESTAMP(3),                 -- set once the bell and the email went out (exactly-once fan-out)
  "created_at"              TIMESTAMP(3) NOT NULL,
  "updated_at"              TIMESTAMP(3) NOT NULL,
  CONSTRAINT "statement_batch_items_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "statement_batch_items" ADD CONSTRAINT "statement_batch_items_batch_fkey"
  FOREIGN KEY ("batch_id") REFERENCES "statement_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statement_batch_items" ADD CONSTRAINT "statement_batch_items_investor_fkey"
  FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statement_batch_items" ADD CONSTRAINT "statement_batch_items_statement_fkey"
  FOREIGN KEY ("statement_id") REFERENCES "statements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statement_batch_items" ADD CONSTRAINT "statement_batch_items_supersedes_fkey"
  FOREIGN KEY ("supersedes_statement_id") REFERENCES "statements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statement_batch_items" ADD CONSTRAINT "statement_batch_items_excluded_by_fkey"
  FOREIGN KEY ("excluded_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statement_batch_items" ADD CONSTRAINT "statement_batch_items_state_chk" CHECK (
  (("status" = 'generated') = ("statement_id" IS NOT NULL))
  AND (("status" = 'failed') = ("error_code" IS NOT NULL))
  AND (("status" = 'excluded') = ("excluded_reason" IS NOT NULL AND "excluded_by" IS NOT NULL))
  AND (("supersedes_statement_id" IS NULL) = ("correction_reason" IS NULL))
);
CREATE UNIQUE INDEX "statement_batch_items_batch_investor_key" ON "statement_batch_items" ("batch_id", "investor_id");
CREATE UNIQUE INDEX "statement_batch_items_statement_key" ON "statement_batch_items" ("statement_id") WHERE "statement_id" IS NOT NULL;
CREATE INDEX "statement_batch_items_status_idx" ON "statement_batch_items" ("batch_id", "status");

-- ============================================================ a monthly statement belongs to a batch and has a version
ALTER TABLE "statements"
  ADD COLUMN "batch_id"      UUID,
  ADD COLUMN "version"       SMALLINT NOT NULL DEFAULT 1,
  ADD COLUMN "supersedes_id" UUID;                         -- a corrected statement names the one it replaces; the original is kept
ALTER TABLE "statements" ADD CONSTRAINT "statements_batch_fkey"
  FOREIGN KEY ("batch_id") REFERENCES "statement_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statements" ADD CONSTRAINT "statements_supersedes_fkey"
  FOREIGN KEY ("supersedes_id") REFERENCES "statements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statements" ADD CONSTRAINT "statements_monthly_chk" CHECK (
  (("kind" = 'monthly') = ("batch_id" IS NOT NULL))
  AND ("version" >= 1)
  AND (("version" > 1) = ("supersedes_id" IS NOT NULL))
  AND ("kind" = 'monthly' OR ("version" = 1 AND "supersedes_id" IS NULL))
  AND ("kind" <> 'monthly' OR (
        "period_start" = date_trunc('month', "period_start")::date
        AND "period_end" = (date_trunc('month', "period_start") + interval '1 month' - interval '1 day')::date))
);
-- One monthly statement per investor, month and version; a statement is corrected at most once (the next correction corrects the correction).
CREATE UNIQUE INDEX "statements_monthly_version_key" ON "statements" ("investor_id", "period_start", "version") WHERE "kind" = 'monthly';
CREATE UNIQUE INDEX "statements_supersedes_key" ON "statements" ("supersedes_id") WHERE "supersedes_id" IS NOT NULL;
CREATE INDEX "statements_batch_idx" ON "statements" ("batch_id") WHERE "batch_id" IS NOT NULL;

-- ============================================================ what can no longer change
-- A published batch, and a discarded one, are never changed again; no batch is ever deleted.
CREATE FUNCTION "statement_batches_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'statement batches are never deleted';
  END IF;
  IF OLD."status" IN ('approved', 'discarded') THEN
    RAISE EXCEPTION 'a published or discarded statement batch is never changed';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER "statement_batches_guard_trg" BEFORE UPDATE OR DELETE ON "statement_batches"
  FOR EACH ROW EXECUTE FUNCTION "statement_batches_guard"();

-- Items change only while their batch is being built or was rejected. After publication only the fan-out's own "notified" stamp may be written, once.
CREATE FUNCTION "statement_batch_items_guard"() RETURNS trigger AS $$
DECLARE batch_status "StatementBatchStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT "status" INTO batch_status FROM "statement_batches" WHERE "id" = OLD."batch_id";
  ELSE
    SELECT "status" INTO batch_status FROM "statement_batches" WHERE "id" = NEW."batch_id";
  END IF;
  IF batch_status IN ('building', 'rejected') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF batch_status = 'approved' AND TG_OP = 'UPDATE' THEN
    IF NEW."batch_id" = OLD."batch_id" AND NEW."investor_id" = OLD."investor_id" AND NEW."status" = OLD."status"
       AND NEW."statement_id" IS NOT DISTINCT FROM OLD."statement_id"
       AND NEW."supersedes_statement_id" IS NOT DISTINCT FROM OLD."supersedes_statement_id"
       AND OLD."notified_at" IS NULL AND NEW."notified_at" IS NOT NULL THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'the items of a batch waiting for approval or published cannot be changed';
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER "statement_batch_items_guard_trg" BEFORE INSERT OR UPDATE OR DELETE ON "statement_batch_items"
  FOR EACH ROW EXECUTE FUNCTION "statement_batch_items_guard"();

-- A statement in a batch waiting for approval or published is never deleted (UPDATE is already refused by statements_no_update).
CREATE FUNCTION "statements_refuse_delete_published"() RETURNS trigger AS $$
BEGIN
  IF OLD."batch_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "statement_batches" b WHERE b."id" = OLD."batch_id" AND b."status" IN ('pending_approval', 'approved')
  ) THEN
    RAISE EXCEPTION 'a statement in a batch waiting for approval or already published cannot be deleted';
  END IF;
  RETURN OLD;
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER "statements_no_delete_published" BEFORE DELETE ON "statements"
  FOR EACH ROW EXECUTE FUNCTION "statements_refuse_delete_published"();

-- ============================================================ reports
CREATE TYPE "ReportKind"   AS ENUM ('aum', 'payout', 'profit_distribution', 'reconciliation', 'commission');
CREATE TYPE "ReportStatus" AS ENUM ('queued', 'running', 'ready', 'failed');
CREATE TYPE "ReportSource" AS ENUM ('scheduled', 'on_demand');
CREATE TYPE "ReportFormat" AS ENUM ('pdf', 'xlsx', 'csv');

CREATE TABLE "reports" (
  "id"            UUID NOT NULL,
  "reference"     TEXT NOT NULL,                          -- RP-AUM-202610-1
  "kind"          "ReportKind" NOT NULL,
  "source"        "ReportSource" NOT NULL,
  "period_start"  DATE NOT NULL,
  "period_end"    DATE NOT NULL,
  "status"        "ReportStatus" NOT NULL DEFAULT 'queued',
  "requested_by"  UUID,                                   -- NULL = the monthly job
  "attempts"      INTEGER NOT NULL DEFAULT 0,
  "error_code"    TEXT,
  "created_at"    TIMESTAMP(3) NOT NULL,
  "started_at"    TIMESTAMP(3),
  "completed_at"  TIMESTAMP(3),
  "data_as_of"    TIMESTAMP(3),                           -- the moment the data was read (printed on the report)
  CONSTRAINT "reports_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "reports" ADD CONSTRAINT "reports_requested_by_fkey"
  FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reports" ADD CONSTRAINT "reports_period_chk" CHECK ("period_start" <= "period_end");
ALTER TABLE "reports" ADD CONSTRAINT "reports_state_chk" CHECK (
  (("status" = 'ready') = ("completed_at" IS NOT NULL AND "data_as_of" IS NOT NULL))
  AND (("status" = 'failed') = ("error_code" IS NOT NULL))
  AND (("source" = 'on_demand') = ("requested_by" IS NOT NULL))
);
CREATE UNIQUE INDEX "reports_reference_key" ON "reports" ("reference");
-- The monthly job runs once per kind and month, however often it is triggered.
CREATE UNIQUE INDEX "reports_scheduled_once_key" ON "reports" ("kind", "period_start") WHERE "source" = 'scheduled';
CREATE INDEX "reports_kind_period_idx" ON "reports" ("kind", "period_start" DESC, "created_at" DESC);
CREATE INDEX "reports_status_idx" ON "reports" ("status", "created_at");

CREATE TABLE "report_files" (
  "id"           UUID NOT NULL,
  "report_id"    UUID NOT NULL,
  "format"       "ReportFormat" NOT NULL,
  "file_name"    TEXT NOT NULL,
  "file_key"     TEXT NOT NULL,                           -- random, never derived from an id or a name
  "content_hash" TEXT NOT NULL,
  "size_bytes"   BIGINT NOT NULL,
  "row_count"    INTEGER,
  "created_at"   TIMESTAMP(3) NOT NULL,
  CONSTRAINT "report_files_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "report_files" ADD CONSTRAINT "report_files_report_fkey"
  FOREIGN KEY ("report_id") REFERENCES "reports"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "report_files" ADD CONSTRAINT "report_files_size_chk" CHECK ("size_bytes" > 0);
CREATE UNIQUE INDEX "report_files_file_key_key" ON "report_files" ("file_key");
CREATE UNIQUE INDEX "report_files_report_format_key" ON "report_files" ("report_id", "format");

-- A finished report is a record of what was read at that moment: never changed, never deleted.
CREATE FUNCTION "reports_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reports are never deleted';
  END IF;
  IF OLD."status" = 'ready' THEN
    RAISE EXCEPTION 'a finished report is never changed';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER "reports_guard_trg" BEFORE UPDATE OR DELETE ON "reports"
  FOR EACH ROW EXECUTE FUNCTION "reports_guard"();

CREATE FUNCTION "report_files_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'report files are never changed or deleted';
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER "report_files_append_only_trg" BEFORE UPDATE OR DELETE ON "report_files"
  FOR EACH ROW EXECUTE FUNCTION "report_files_append_only"();
