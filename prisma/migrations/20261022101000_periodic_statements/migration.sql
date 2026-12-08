-- Quarterly and annual statements, per investment, on its own calendar from its start date. They reuse the monthly batches (statement_batches):
-- a weekly `periodic` batch issues every window that ended in one ISO week; follow-up and correction batches work within their own series.
-- Prisma has no syntax for the partial unique indexes and CHECKs below; they exist only here (schema.prisma points at this file).

-- ============================================================ batches: a series (existing rows are monthly)
ALTER TABLE "statement_batches" ADD COLUMN "series" "StatementBatchSeries" NOT NULL DEFAULT 'monthly';
ALTER TABLE "statement_batches" DROP CONSTRAINT "statement_batches_month_chk";
-- A monthly-series batch covers one calendar month; a periodic one covers one ISO week, Monday to Sunday.
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_period_chk" CHECK (
  ("series" = 'monthly'
     AND "period_start" = date_trunc('month', "period_start")::date
     AND "period_end" = (date_trunc('month', "period_start") + interval '1 month' - interval '1 day')::date)
  OR ("series" = 'periodic'
     AND EXTRACT(ISODOW FROM "period_start") = 1
     AND "period_end" = "period_start" + 6)
);
ALTER TABLE "statement_batches" DROP CONSTRAINT "statement_batches_kind_chk";
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_kind_chk" CHECK (
  (("kind" IN ('monthly', 'periodic')) = ("sequence" = 1))
  AND (("kind" = 'follow_up') = ("follows_batch_id" IS NOT NULL))
  AND ("kind" <> 'monthly' OR "series" = 'monthly')
  AND ("kind" <> 'periodic' OR "series" = 'periodic')
);
-- One live batch per series, period and sequence (a discarded one does not count, so its number can be used again).
DROP INDEX "statement_batches_live_key";
CREATE UNIQUE INDEX "statement_batches_live_key" ON "statement_batches" ("series", "period_start", "sequence") WHERE "status" <> 'discarded';

-- ============================================================ items: a periodic item is one investment, one kind, one window
ALTER TABLE "statement_batch_items"
  ADD COLUMN "investment_id"  UUID,
  ADD COLUMN "statement_kind" "StatementKind",
  ADD COLUMN "period_start"   DATE,
  ADD COLUMN "period_end"     DATE;
ALTER TABLE "statement_batch_items" ADD CONSTRAINT "statement_batch_items_investment_fkey"
  FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statement_batch_items" ADD CONSTRAINT "statement_batch_items_subject_chk" CHECK (
  ("investment_id" IS NULL AND "statement_kind" IS NULL AND "period_start" IS NULL AND "period_end" IS NULL)
  OR ("investment_id" IS NOT NULL AND "statement_kind" IN ('quarterly', 'annual')
      AND "period_start" IS NOT NULL AND "period_end" IS NOT NULL AND "period_start" <= "period_end")
);
DROP INDEX "statement_batch_items_batch_investor_key";
CREATE UNIQUE INDEX "statement_batch_items_batch_investor_key" ON "statement_batch_items" ("batch_id", "investor_id") WHERE "investment_id" IS NULL;
CREATE UNIQUE INDEX "statement_batch_items_batch_investment_key" ON "statement_batch_items" ("batch_id", "investment_id", "statement_kind") WHERE "investment_id" IS NOT NULL;
CREATE INDEX "statement_batch_items_investment_idx" ON "statement_batch_items" ("investment_id") WHERE "investment_id" IS NOT NULL;

-- The published-item guard keeps every column fixed but the fan-out's own "notified" stamp, written once (the new columns included).
CREATE OR REPLACE FUNCTION "statement_batch_items_guard"() RETURNS trigger AS $$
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
    IF (to_jsonb(NEW) - 'notified_at' - 'updated_at') = (to_jsonb(OLD) - 'notified_at' - 'updated_at')
       AND OLD."notified_at" IS NULL AND NEW."notified_at" IS NOT NULL THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'the items of a batch waiting for approval or published cannot be changed';
END
$$ LANGUAGE plpgsql;

-- ============================================================ statements: quarterly and annual belong to a batch and are versioned like monthly
ALTER TABLE "statements" DROP CONSTRAINT "statements_monthly_chk";
ALTER TABLE "statements" ADD CONSTRAINT "statements_batched_chk" CHECK (
  (("kind" IN ('monthly', 'quarterly', 'annual')) = ("batch_id" IS NOT NULL))
  AND ("version" >= 1)
  AND (("version" > 1) = ("supersedes_id" IS NOT NULL))
  AND ("kind" IN ('monthly', 'quarterly', 'annual') OR ("version" = 1 AND "supersedes_id" IS NULL))
  AND ("kind" <> 'monthly' OR (
        "period_start" = date_trunc('month', "period_start")::date
        AND "period_end" = (date_trunc('month', "period_start") + interval '1 month' - interval '1 day')::date))
  AND ("kind" NOT IN ('quarterly', 'annual') OR "investment_id" IS NOT NULL)
);
-- One quarterly or annual statement per investment, kind, window and version.
CREATE UNIQUE INDEX "statements_periodic_version_key" ON "statements" ("investment_id", "kind", "period_start", "version") WHERE "kind" IN ('quarterly', 'annual');
