-- The returns engine, part 2 of 2: package terms, the range frozen on an investment, profit periods and
-- distributions. Prisma's schema has no syntax for the CHECK constraints, the exclusion constraint or the
-- triggers below, so they exist only here (schema.prisma points at this file).

-- ============================================================ package terms
ALTER TABLE "packages"
  ADD COLUMN "default_investor_share_pct" DECIMAL(5,2) NOT NULL DEFAULT 70.00,
  ADD CONSTRAINT "packages_default_share_chk" CHECK ("default_investor_share_pct" BETWEEN 0 AND 100);

-- A fixed-tenure package's range stays on roi_min / roi_max; the two come as an ordered pair.
ALTER TABLE "packages"
  ADD CONSTRAINT "packages_roi_pair_chk" CHECK (
    ("roi_min" IS NULL AND "roi_max" IS NULL)
    OR ("roi_min" IS NOT NULL AND "roi_max" IS NOT NULL AND "roi_min" >= 0 AND "roi_min" <= "roi_max")
  );

-- One range per tenure for a package whose tenure the investor chooses. That the tiers cover every tenure
-- offered (1 to 5 years) is a service check, at save and at publish: SQL cannot see which tenures are offered.
CREATE TABLE "package_roi_tiers" (
    "id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "tenure_years" INTEGER NOT NULL,
    "roi_min" DECIMAL(5,2) NOT NULL,
    "roi_max" DECIMAL(5,2) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "package_roi_tiers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "package_roi_tiers_range_chk" CHECK ("tenure_years" >= 1 AND "roi_min" >= 0 AND "roi_min" <= "roi_max")
);
CREATE UNIQUE INDEX "package_roi_tiers_package_id_tenure_years_key" ON "package_roi_tiers"("package_id", "tenure_years");
ALTER TABLE "package_roi_tiers" ADD CONSTRAINT "package_roi_tiers_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================ the range frozen on an investment
ALTER TABLE "investments"
  ADD COLUMN "roi_min_annual" DECIMAL(5,2),
  ADD COLUMN "roi_max_annual" DECIMAL(5,2),
  ADD CONSTRAINT "investments_roi_pair_chk" CHECK (
    ("roi_min_annual" IS NULL AND "roi_max_annual" IS NULL)
    OR ("roi_min_annual" IS NOT NULL AND "roi_max_annual" IS NOT NULL AND "roi_min_annual" >= 0 AND "roi_min_annual" <= "roi_max_annual")
  );

-- Once set, never changed (the same idea as investor_rfid). Setting it from NULL stays possible: the signing
-- update, the backfill and a super admin supplying a missing one.
CREATE FUNCTION "investments_roi_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."roi_min_annual" IS NOT NULL
     AND (NEW."roi_min_annual" IS DISTINCT FROM OLD."roi_min_annual" OR NEW."roi_max_annual" IS DISTINCT FROM OLD."roi_max_annual") THEN
    RAISE EXCEPTION 'An investment''s ROI range is frozen once set and cannot be changed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "investments_roi_frozen" BEFORE UPDATE ON "investments"
  FOR EACH ROW EXECUTE FUNCTION "investments_roi_frozen"();

-- Backfill, the deterministic part: signed investments on a fixed-tenure package that has a range. A
-- dynamic package's investments are filled from the tier for their chosen tenure by
-- `npm run db:backfill-roi-ranges` once tiers exist; anything it cannot settle it reports and leaves empty.
UPDATE "investments" i
SET "roi_min_annual" = p."roi_min", "roi_max_annual" = p."roi_max"
FROM "packages" p
WHERE p."id" = i."package_id" AND i."status" <> 'draft' AND p."is_dynamic" = false
  AND p."roi_min" IS NOT NULL AND p."roi_max" IS NOT NULL AND i."roi_min_annual" IS NULL;

-- ============================================================ profit periods and distributions
-- Nothing has ever written these tables (the module is new); refuse to reshape them if something has.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "profit_periods") OR EXISTS (SELECT 1 FROM "distributions") OR EXISTS (SELECT 1 FROM "payouts") THEN
    RAISE EXCEPTION 'profit_periods, distributions or payouts already hold rows; this migration reshapes them and expects none';
  END IF;
END $$;

CREATE TYPE "DistributionOutcome" AS ENUM ('above_cap', 'in_range', 'below_floor', 'loss');

ALTER TABLE "profit_periods"
  DROP COLUMN "target_type",
  DROP COLUMN "target_id",
  DROP COLUMN "return_rate",
  ADD COLUMN "package_id" UUID NOT NULL,
  ADD COLUMN "rate_annual" DECIMAL(7,4) NOT NULL,
  ADD COLUMN "investor_share_pct" DECIMAL(5,2) NOT NULL,
  ADD COLUMN "package_default_share_pct" DECIMAL(5,2) NOT NULL,
  ADD COLUMN "split_reason" TEXT,
  ADD COLUMN "created_by" UUID NOT NULL,
  ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL,
  ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL,
  ADD COLUMN "approval_request_id" UUID,
  ADD COLUMN "published_at" TIMESTAMP(3),
  ADD COLUMN "published_by" UUID,
  ADD COLUMN "accrual_completed_at" TIMESTAMP(3),
  ADD COLUMN "reversed_at" TIMESTAMP(3),
  ADD COLUMN "reversed_by" UUID,
  ADD COLUMN "reversal_approval_request_id" UUID,
  ADD CONSTRAINT "profit_periods_dates_chk" CHECK ("period_end" >= "period_start"),
  ADD CONSTRAINT "profit_periods_rate_chk" CHECK ("rate_annual" >= -100),
  ADD CONSTRAINT "profit_periods_share_chk" CHECK ("investor_share_pct" BETWEEN 0 AND 100),
  ADD CONSTRAINT "profit_periods_default_share_chk" CHECK ("package_default_share_pct" BETWEEN 0 AND 100),
  -- A split that is not the package's default needs a written reason.
  ADD CONSTRAINT "profit_periods_reason_chk" CHECK (
    "investor_share_pct" = "package_default_share_pct" OR ("split_reason" IS NOT NULL AND btrim("split_reason") <> '')
  ),
  ADD CONSTRAINT "profit_periods_accrual_chk" CHECK ("accrual_completed_at" IS NULL OR "published_at" IS NOT NULL);
DROP TYPE "ProfitTargetType";

ALTER TABLE "profit_periods" ADD CONSTRAINT "profit_periods_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "profit_periods_package_id_period_start_idx" ON "profit_periods"("package_id", "period_start");

-- No two live periods of one package may cover the same day (a reversed period no longer counts).
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "profit_periods" ADD CONSTRAINT "profit_periods_no_overlap" EXCLUDE USING gist (
  "package_id" WITH =,
  daterange("period_start", "period_end", '[]') WITH &&
) WHERE ("status" IN ('draft', 'pending_approval', 'published'));

-- Distributions: one row per investment per period, every figure kept so a credit can be explained
-- without recomputing it.
ALTER TABLE "distributions" RENAME COLUMN "investor_share" TO "actual_investor_share";
ALTER TABLE "distributions"
  DROP COLUMN "category_id",
  ALTER COLUMN "profit_period_id" SET NOT NULL,
  ALTER COLUMN "status" SET DEFAULT 'accrued',
  ADD COLUMN "days_in_period" INTEGER NOT NULL,
  ADD COLUMN "days_active" INTEGER NOT NULL,
  ADD COLUMN "capital_base" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "rate_annual" DECIMAL(7,4) NOT NULL,
  ADD COLUMN "investor_share_pct" DECIMAL(5,2) NOT NULL,
  ADD COLUMN "roi_min_annual" DECIMAL(5,2) NOT NULL,
  ADD COLUMN "roi_max_annual" DECIMAL(5,2) NOT NULL,
  ADD COLUMN "floor_amount" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "cap_amount" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "credited_amount" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "outcome" "DistributionOutcome" NOT NULL,
  ADD COLUMN "floor_topup_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "loss_covered_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "buffer_added" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "buffer_used" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "advance_added" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "advance_floor_part" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "advance_loss_part" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "advance_repaid" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "buffer_before" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "buffer_after" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "advance_before" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "advance_after" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "reversal_ledger_transaction_id" UUID,
  ADD COLUMN "reversed_at" TIMESTAMP(3),
  ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL,
  ADD CONSTRAINT "distributions_credit_chk" CHECK ("credited_amount" >= 0 AND "floor_amount" <= "cap_amount"),
  ADD CONSTRAINT "distributions_buffer_chk" CHECK (
    "buffer_after" >= 0 AND "buffer_after" = "buffer_before" + "buffer_added" - "buffer_used"
  ),
  ADD CONSTRAINT "distributions_advance_chk" CHECK (
    "advance_after" >= 0 AND "advance_after" = "advance_before" + "advance_added" - "advance_repaid"
    AND "advance_added" = "advance_floor_part" + "advance_loss_part"
  ),
  -- BricketX keeps the rest of a profit; in a loss the investor's share is the whole loss.
  ADD CONSTRAINT "distributions_split_chk" CHECK (
    ("gross_amount" >= 0 AND "actual_investor_share" + "bricketx_share" = "gross_amount")
    OR ("gross_amount" < 0 AND "bricketx_share" = 0 AND "actual_investor_share" = "gross_amount")
  ),
  -- What was short of the floor, in its two parts, is exactly the floor less the actual share.
  ADD CONSTRAINT "distributions_shortfall_chk" CHECK (
    "floor_topup_amount" + "loss_covered_amount" =
      CASE WHEN "outcome" IN ('below_floor', 'loss') THEN "floor_amount" - "actual_investor_share" ELSE 0 END
  );
ALTER TABLE "distributions" ADD CONSTRAINT "distributions_reversal_ledger_transaction_id_fkey"
  FOREIGN KEY ("reversal_ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "distributions_profit_period_id_investment_id_key" ON "distributions"("profit_period_id", "investment_id");
CREATE INDEX "distributions_investment_id_created_at_idx" ON "distributions"("investment_id", "created_at");

-- Only a distribution's status and its reversal may ever change, and it is never deleted: a mistake is
-- corrected by reversing the period (and, once a payout has used it, by a later period).
CREATE FUNCTION "distributions_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A distribution cannot be deleted; reverse its period instead';
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'reversal_ledger_transaction_id' - 'reversed_at')
     IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'reversal_ledger_transaction_id' - 'reversed_at') THEN
    RAISE EXCEPTION 'A distribution''s figures cannot be changed; reverse its period instead';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "distributions_immutable" BEFORE UPDATE OR DELETE ON "distributions"
  FOR EACH ROW EXECUTE FUNCTION "distributions_immutable"();

-- ============================================================ leftover of the bank-details simplification
-- Airwallex's answer is now recorded as the details apply, so a pending change no longer carries it.
ALTER TABLE "investing_account_pending_changes" DROP COLUMN "validated";
