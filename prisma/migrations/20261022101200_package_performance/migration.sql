-- Historical performance on package pages: per package and calendar year, the average annual return actually credited to its investors.
--
-- A row is one year's figure, written when an admin raises it and shown to investors only once a second person has approved it
-- (package_performance:publish). The figure, how it was made and who asked never change; a pending row only moves to a decision, and a
-- published one only to `retracted`, which happens by itself when a profit period overlapping that year is reversed. Prisma has no syntax for
-- the partial unique index, the CHECKs, the deferred foreign key or the triggers below: they exist only here (schema.prisma points at this file).

CREATE TYPE "PackagePerformanceStatus" AS ENUM ('pending_approval', 'published', 'rejected', 'withdrawn', 'retracted');

CREATE TABLE "package_performance_years" (
  "id"                        UUID                       NOT NULL,
  "package_id"                UUID                       NOT NULL,
  "year"                      INTEGER                    NOT NULL,
  -- The first day the figure covers: 1 January, or the package's first earning day in a partial first year.
  "from_date"                 DATE                       NOT NULL,
  -- Always 31 December: only a year that has ended has a figure.
  "to_date"                   DATE                       NOT NULL,
  -- Credited / (capital x days / 365), as a percentage, one decimal.
  "average_annual_return_pct" DECIMAL(6, 1)              NOT NULL,
  -- How it was made (admin-only): the distinct investors credited, the capital-days and the amount credited over the days in the year.
  "investor_count"            INTEGER                    NOT NULL,
  "capital_days"              DECIMAL(24, 2)             NOT NULL,
  "credited_total"            DECIMAL(18, 2)             NOT NULL,
  -- The minimum number of investors in force when it was raised.
  "min_investors"             INTEGER                    NOT NULL,
  -- The lowest signed minimum and the highest signed maximum annual return among the investments counted.
  "range_min_pct"             DECIMAL(5, 2)              NOT NULL,
  "range_max_pct"             DECIMAL(5, 2)              NOT NULL,
  -- SHA-256 (hex) of the distributions read to make the figure; approval recomputes it and refuses a different one.
  "inputs_hash"               TEXT                       NOT NULL,
  "status"                    "PackagePerformanceStatus" NOT NULL DEFAULT 'pending_approval',
  "raised_by"                 UUID                       NOT NULL,
  "approval_request_id"       UUID                       NOT NULL,
  "created_at"                TIMESTAMP(3)               NOT NULL,
  "decided_at"                TIMESTAMP(3),
  "published_at"              TIMESTAMP(3),
  "retracted_at"              TIMESTAMP(3),
  -- The reversed profit period that retracted it.
  "retracted_by_period_id"    UUID,
  CONSTRAINT "package_performance_years_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "package_performance_years_package_idx" ON "package_performance_years" ("package_id", "year");
-- Each row points to exactly one real approval request, and a request belongs to at most one row.
CREATE UNIQUE INDEX "package_performance_years_approval_request_key" ON "package_performance_years" ("approval_request_id");
-- At most one live figure per package and year: waiting for approval, or published. Rejected, withdrawn and retracted ones are history.
CREATE UNIQUE INDEX "package_performance_years_one_live" ON "package_performance_years" ("package_id", "year")
  WHERE "status" IN ('pending_approval', 'published');

ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_package_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_raised_by_fkey"
  FOREIGN KEY ("raised_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_retracted_by_period_fkey"
  FOREIGN KEY ("retracted_by_period_id") REFERENCES "profit_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The row is written BEFORE its approval request is raised (the super admin's raise executes at once and reads the row), so this check is
-- deferred to the end of the transaction: by commit the request must exist.
ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_approval_request_fkey"
  FOREIGN KEY ("approval_request_id") REFERENCES "approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- An ended calendar year: it ends on 31 December, starts on or after 1 January of the same year, and a partial first year has 90 days or more.
ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_window_chk" CHECK (
  "year" BETWEEN 2000 AND 2200
  AND "to_date" = make_date("year", 12, 31)
  AND "from_date" >= make_date("year", 1, 1)
  AND "to_date" - "from_date" + 1 >= 90
);
-- Never a loss, and only a figure that rests on real capital and enough investors.
ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_figures_chk" CHECK (
  "average_annual_return_pct" >= 0
  AND "credited_total" >= 0
  AND "capital_days" > 0
  AND "min_investors" >= 1
  AND "investor_count" >= "min_investors"
);
-- Every investment counted was credited inside its signed range, so the average lies between the lowest minimum and the highest maximum
-- (compared at the figure's one decimal).
ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_range_chk" CHECK (
  "range_min_pct" <= "range_max_pct"
  AND "average_annual_return_pct" BETWEEN round("range_min_pct", 1) AND round("range_max_pct", 1)
);
ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_inputs_hash_chk" CHECK ("inputs_hash" ~ '^[0-9a-f]{64}$');
-- The status and its dates agree: decided iff not pending; published_at set once published (kept when retracted); retracted iff retracted_at
-- and the period that retracted it are set.
ALTER TABLE "package_performance_years" ADD CONSTRAINT "package_performance_years_status_chk" CHECK (
  (("status" = 'pending_approval') = ("decided_at" IS NULL))
  AND (("status" IN ('published', 'retracted')) = ("published_at" IS NOT NULL))
  AND (("status" = 'retracted') = ("retracted_at" IS NOT NULL))
  AND (("status" = 'retracted') = ("retracted_by_period_id" IS NOT NULL))
);

-- What was raised is evidence and never changes. A pending row only moves to a decision; a published one only to retracted; anything else
-- decided is not changed at all.
CREATE FUNCTION "refuse_package_performance_change"() RETURNS trigger AS $$
BEGIN
  IF OLD."package_id" IS DISTINCT FROM NEW."package_id"
    OR OLD."year" IS DISTINCT FROM NEW."year"
    OR OLD."from_date" IS DISTINCT FROM NEW."from_date"
    OR OLD."to_date" IS DISTINCT FROM NEW."to_date"
    OR OLD."average_annual_return_pct" IS DISTINCT FROM NEW."average_annual_return_pct"
    OR OLD."investor_count" IS DISTINCT FROM NEW."investor_count"
    OR OLD."capital_days" IS DISTINCT FROM NEW."capital_days"
    OR OLD."credited_total" IS DISTINCT FROM NEW."credited_total"
    OR OLD."min_investors" IS DISTINCT FROM NEW."min_investors"
    OR OLD."range_min_pct" IS DISTINCT FROM NEW."range_min_pct"
    OR OLD."range_max_pct" IS DISTINCT FROM NEW."range_max_pct"
    OR OLD."inputs_hash" IS DISTINCT FROM NEW."inputs_hash"
    OR OLD."raised_by" IS DISTINCT FROM NEW."raised_by"
    OR OLD."approval_request_id" IS DISTINCT FROM NEW."approval_request_id"
    OR OLD."created_at" IS DISTINCT FROM NEW."created_at"
  THEN
    RAISE EXCEPTION 'A performance figure cannot be changed once it is raised';
  END IF;
  IF OLD."status" = 'pending_approval' THEN
    RETURN NEW;
  END IF;
  IF OLD."status" = 'published' AND NEW."status" = 'retracted'
    AND OLD."decided_at" IS NOT DISTINCT FROM NEW."decided_at"
    AND OLD."published_at" IS NOT DISTINCT FROM NEW."published_at"
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'A decided performance figure cannot be changed (a published one can only be retracted)';
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "package_performance_years_frozen" BEFORE UPDATE ON "package_performance_years"
  FOR EACH ROW EXECUTE FUNCTION "refuse_package_performance_change"();

-- A figure is a record of what investors were shown: it is never deleted.
CREATE FUNCTION "refuse_package_performance_delete"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'A performance figure cannot be deleted';
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "package_performance_years_no_delete" BEFORE DELETE ON "package_performance_years"
  FOR EACH ROW EXECUTE FUNCTION "refuse_package_performance_delete"();

-- The platform-wide setting (one row, absent until first saved; NULL means the default of 5): the fewest distinct investors a year must have
-- been credited to before its figure can be raised. Changed by the super admin only.
CREATE TABLE "package_performance_settings" (
  "id"            BOOLEAN      NOT NULL DEFAULT true,
  "min_investors" INTEGER,
  "updated_by"    UUID         NOT NULL,
  "updated_at"    TIMESTAMP(3) NOT NULL,
  CONSTRAINT "package_performance_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "package_performance_settings_singleton_chk" CHECK ("id"),
  CONSTRAINT "package_performance_settings_min_investors_chk" CHECK ("min_investors" IS NULL OR "min_investors" BETWEEN 1 AND 1000)
);

ALTER TABLE "package_performance_settings" ADD CONSTRAINT "package_performance_settings_updated_by_fkey"
  FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
