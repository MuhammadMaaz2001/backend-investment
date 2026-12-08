-- Slice 5 (maturity, early exit, withdrawals). Prisma's schema has no syntax for the partial unique indexes, CHECK constraints or triggers below, so they exist only here (schema.prisma points at this file).

-- Nothing has ever written withdrawals (the table has been unused since the first migration); refuse to reshape it if something has, because the new columns are NOT NULL.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "withdrawals") THEN
    RAISE EXCEPTION 'withdrawals already holds rows; this migration reshapes it and expects none';
  END IF;
END $$;

CREATE TYPE "MaturityKind" AS ENUM ('maturity', 'early_exit');
CREATE TYPE "MaturitySettlementStatus" AS ENUM ('pending_approval', 'settled', 'rejected', 'cancelled');
CREATE TYPE "MaturityRequestStatus" AS ENUM ('requested', 'plan_confirmed', 'reinvestment_committed', 'completed', 'declined', 'cancelled');
CREATE TYPE "EarlyExitStatus" AS ENUM ('requested', 'under_review', 'deferred', 'conditions_attached', 'approved', 'rejected', 'settled', 'cancelled');
CREATE TYPE "EarlyExitDeductionCategory" AS ENUM ('administrative_costs', 'valuation_adjustment', 'liquidity_discount', 'bank_charges', 'legal_costs', 'audit_costs', 'early_withdrawal_deduction', 'other');
CREATE TYPE "WithdrawalHoldReason" AS ENUM ('no_bank_account', 'bank_details_incomplete', 'bank_not_validated', 'bank_details_refused', 'bank_details_changed', 'returned_by_bank', 'compliance', 'admin_hold');

-- ============================================================ investments
ALTER TABLE "investments"
  ADD COLUMN "original_maturity_date" DATE,
  ADD COLUMN "maturity_alert_sent_at" TIMESTAMP(3),
  ADD COLUMN "maturity_notice_sent_at" TIMESTAMP(3),
  ADD COLUMN "maturity_notice_sent_by" UUID,
  ADD COLUMN "reinvested_from_investment_id" UUID;
ALTER TABLE "investments" ADD CONSTRAINT "investments_reinvested_from_investment_id_fkey" FOREIGN KEY ("reinvested_from_investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- One reinvestment per matured investment (a cancelled draft does not count, so it can be redone).
CREATE UNIQUE INDEX "investments_one_reinvestment_per_source" ON "investments"("reinvested_from_investment_id") WHERE "reinvested_from_investment_id" IS NOT NULL AND "status" <> 'cancelled';
-- The daily maturity job looks for active investments by date.
CREATE INDEX "investments_status_maturity_date_idx" ON "investments"("status", "maturity_date");

-- The signed maturity date (kept when an early exit moves maturity_date) and the source of a reinvestment: once set, never changed. maturity_date itself is NOT guarded here (existing test factories rewrite it); the early-exit service is the only code that moves it.
CREATE FUNCTION "investments_maturity_fields_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."original_maturity_date" IS NOT NULL AND NEW."original_maturity_date" IS DISTINCT FROM OLD."original_maturity_date" THEN
    RAISE EXCEPTION 'An investment''s signed maturity date is kept once an early exit has moved it and cannot be changed';
  END IF;
  IF OLD."reinvested_from_investment_id" IS NOT NULL AND NEW."reinvested_from_investment_id" IS DISTINCT FROM OLD."reinvested_from_investment_id" THEN
    RAISE EXCEPTION 'The investment a reinvestment came from cannot be changed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "investments_maturity_fields_frozen" BEFORE UPDATE ON "investments" FOR EACH ROW EXECUTE FUNCTION "investments_maturity_fields_frozen"();

-- ============================================================ early exit requests (the investor's written notice and the company's answer)
CREATE TABLE "early_exit_requests" (
  "id" UUID NOT NULL,
  "investment_id" UUID NOT NULL,
  "investor_id" UUID NOT NULL,
  "status" "EarlyExitStatus" NOT NULL DEFAULT 'requested',
  "investor_message" TEXT NOT NULL,
  "decision_note" TEXT,
  "conditions" TEXT,
  "deferred_until" DATE,
  "decided_by" UUID,
  "decided_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "early_exit_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "early_exit_requests_message_chk" CHECK (length(btrim("investor_message")) > 0),
  CONSTRAINT "early_exit_requests_decided_chk" CHECK ("status" NOT IN ('rejected', 'deferred', 'conditions_attached', 'approved', 'settled') OR ("decided_by" IS NOT NULL AND "decided_at" IS NOT NULL)),
  CONSTRAINT "early_exit_requests_note_chk" CHECK ("status" NOT IN ('rejected', 'deferred', 'conditions_attached') OR length(btrim(COALESCE("decision_note", ''))) > 0),
  CONSTRAINT "early_exit_requests_conditions_chk" CHECK ("status" <> 'conditions_attached' OR length(btrim(COALESCE("conditions", ''))) > 0)
);
ALTER TABLE "early_exit_requests" ADD CONSTRAINT "early_exit_requests_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "early_exit_requests" ADD CONSTRAINT "early_exit_requests_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "early_exit_requests_one_open_per_investment" ON "early_exit_requests"("investment_id") WHERE "status" IN ('requested', 'under_review', 'deferred', 'conditions_attached', 'approved');
CREATE INDEX "early_exit_requests_investor_id_idx" ON "early_exit_requests"("investor_id");
CREATE INDEX "early_exit_requests_status_idx" ON "early_exit_requests"("status");

-- ============================================================ settlements (one per investment, at maturity or early exit)
CREATE TABLE "maturity_settlements" (
  "id" UUID NOT NULL,
  "investment_id" UUID NOT NULL,
  "investor_id" UUID NOT NULL,
  "kind" "MaturityKind" NOT NULL,
  "status" "MaturitySettlementStatus" NOT NULL DEFAULT 'pending_approval',
  "principal_unlocked" DECIMAL(18,2) NOT NULL,
  "buffer_released" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "advance_outstanding" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "advance_deducted" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "advance_written_off" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "advance_reason" TEXT,
  "exit_deductions_total" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "amount_due" DECIMAL(18,2) NOT NULL,
  "effective_date" DATE NOT NULL,
  "early_exit_request_id" UUID,
  "approval_request_id" UUID,
  "raised_by" UUID NOT NULL,
  "unlock_ledger_transaction_id" UUID,
  "buffer_ledger_transaction_id" UUID,
  "advance_ledger_transaction_id" UUID,
  "deductions_ledger_transaction_id" UUID,
  "settled_at" TIMESTAMP(3),
  "closed_out_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "maturity_settlements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "maturity_settlements_amounts_chk" CHECK ("principal_unlocked" > 0 AND "buffer_released" >= 0 AND "advance_outstanding" >= 0 AND "advance_deducted" >= 0 AND "advance_written_off" >= 0 AND "exit_deductions_total" >= 0),
  CONSTRAINT "maturity_settlements_advance_chk" CHECK ("advance_deducted" <= "advance_outstanding" AND "advance_deducted" + "advance_written_off" = "advance_outstanding"),
  CONSTRAINT "maturity_settlements_due_chk" CHECK ("amount_due" >= 0 AND "amount_due" = "principal_unlocked" - "advance_deducted" - "exit_deductions_total"),
  -- A deduction from principal always carries the admin's reason (never shown to the investor).
  CONSTRAINT "maturity_settlements_reason_chk" CHECK ("advance_deducted" = 0 OR length(btrim(COALESCE("advance_reason", ''))) > 0),
  -- An early exit names its request and may have deductions; a settlement at maturity has neither.
  CONSTRAINT "maturity_settlements_kind_chk" CHECK (("kind" = 'early_exit') = ("early_exit_request_id" IS NOT NULL) AND ("kind" = 'early_exit' OR "exit_deductions_total" = 0)),
  CONSTRAINT "maturity_settlements_settled_chk" CHECK (("status" = 'settled') = ("settled_at" IS NOT NULL)),
  CONSTRAINT "maturity_settlements_closed_chk" CHECK ("closed_out_at" IS NULL OR "status" = 'settled')
);
ALTER TABLE "maturity_settlements" ADD CONSTRAINT "maturity_settlements_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maturity_settlements" ADD CONSTRAINT "maturity_settlements_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maturity_settlements" ADD CONSTRAINT "maturity_settlements_early_exit_request_id_fkey" FOREIGN KEY ("early_exit_request_id") REFERENCES "early_exit_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- One live settlement per investment (a rejected or cancelled one can be raised again).
CREATE UNIQUE INDEX "maturity_settlements_one_live_per_investment" ON "maturity_settlements"("investment_id") WHERE "status" IN ('pending_approval', 'settled');
CREATE INDEX "maturity_settlements_investor_id_idx" ON "maturity_settlements"("investor_id");
CREATE INDEX "maturity_settlements_status_idx" ON "maturity_settlements"("status");

-- A settled settlement is evidence of what was posted: only closed_out_at (and updated_at) may change afterwards; a rejected or cancelled one never changes; none is ever deleted.
CREATE FUNCTION "maturity_settlements_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A settlement cannot be deleted';
  END IF;
  IF OLD."status" IN ('rejected', 'cancelled') THEN
    RAISE EXCEPTION 'A settlement that was rejected or cancelled cannot be changed';
  END IF;
  IF OLD."status" = 'settled' AND (to_jsonb(NEW) - 'closed_out_at' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'closed_out_at' - 'updated_at') THEN
    RAISE EXCEPTION 'A settled settlement cannot be changed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "maturity_settlements_guard" BEFORE UPDATE OR DELETE ON "maturity_settlements" FOR EACH ROW EXECUTE FUNCTION "maturity_settlements_guard"();

-- ============================================================ early-exit deductions (by category, each with a note)
CREATE TABLE "settlement_deductions" (
  "id" UUID NOT NULL,
  "settlement_id" UUID NOT NULL,
  "category" "EarlyExitDeductionCategory" NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "note" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "settlement_deductions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "settlement_deductions_amount_chk" CHECK ("amount" > 0),
  CONSTRAINT "settlement_deductions_note_chk" CHECK (length(btrim("note")) > 0)
);
ALTER TABLE "settlement_deductions" ADD CONSTRAINT "settlement_deductions_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "maturity_settlements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "settlement_deductions_settlement_id_idx" ON "settlement_deductions"("settlement_id");

-- Deductions can only be written, changed or removed while their settlement is still waiting for approval.
CREATE FUNCTION "settlement_deductions_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_status "MaturitySettlementStatus";
BEGIN
  SELECT "status" INTO parent_status FROM "maturity_settlements" WHERE "id" = CASE WHEN TG_OP = 'INSERT' THEN NEW."settlement_id" ELSE OLD."settlement_id" END;
  IF parent_status IS DISTINCT FROM 'pending_approval' THEN
    RAISE EXCEPTION 'Deductions cannot be changed once their settlement has been decided';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER "settlement_deductions_guard" BEFORE INSERT OR UPDATE OR DELETE ON "settlement_deductions" FOR EACH ROW EXECUTE FUNCTION "settlement_deductions_guard"();

-- The settlement's total always equals the sum of its deduction lines, checked at commit (deductions are written in the same transaction as the settlement).
CREATE FUNCTION "maturity_settlements_deductions_sum"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."exit_deductions_total" <> COALESCE((SELECT SUM("amount") FROM "settlement_deductions" WHERE "settlement_id" = NEW."id"), 0) THEN
    RAISE EXCEPTION 'A settlement''s deductions total does not equal the sum of its deduction lines';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "maturity_settlements_deductions_sum" AFTER INSERT OR UPDATE ON "maturity_settlements" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "maturity_settlements_deductions_sum"();

-- ============================================================ maturity requests (the investor's choice, and the terms an admin confirms)
-- No separate option column: no package = withdraw everything; a package with no amount = reinvest everything; a package with an amount = partial.
CREATE TABLE "maturity_requests" (
  "id" UUID NOT NULL,
  "investment_id" UUID NOT NULL,
  "investor_id" UUID NOT NULL,
  "status" "MaturityRequestStatus" NOT NULL DEFAULT 'requested',
  "requested_package_id" UUID,
  "requested_reinvest_amount" DECIMAL(18,2),
  "requested_tenure_years" INTEGER,
  "requested_payout_frequency" "PayoutFrequency",
  "investor_note" TEXT,
  "plan_package_id" UUID,
  "plan_amount" DECIMAL(18,2),
  "plan_tenure_years" INTEGER,
  "plan_payout_frequency" "PayoutFrequency",
  "plan_confirmed_by" UUID,
  "plan_confirmed_at" TIMESTAMP(3),
  "admin_note" TEXT,
  "reinvestment_investment_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "maturity_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "maturity_requests_requested_chk" CHECK (("requested_package_id" IS NULL) = ("requested_payout_frequency" IS NULL) AND ("requested_package_id" IS NOT NULL OR ("requested_reinvest_amount" IS NULL AND "requested_tenure_years" IS NULL))),
  CONSTRAINT "maturity_requests_requested_min_chk" CHECK ("requested_reinvest_amount" IS NULL OR "requested_reinvest_amount" >= 50000),
  CONSTRAINT "maturity_requests_plan_chk" CHECK (("plan_package_id" IS NULL) = ("plan_amount" IS NULL) AND ("plan_package_id" IS NULL) = ("plan_payout_frequency" IS NULL) AND ("plan_package_id" IS NULL) = ("plan_confirmed_at" IS NULL)),
  CONSTRAINT "maturity_requests_plan_min_chk" CHECK ("plan_amount" IS NULL OR "plan_amount" >= 50000),
  CONSTRAINT "maturity_requests_status_chk" CHECK ("status" NOT IN ('plan_confirmed', 'reinvestment_committed') OR "plan_package_id" IS NOT NULL),
  CONSTRAINT "maturity_requests_committed_chk" CHECK ("status" <> 'reinvestment_committed' OR "reinvestment_investment_id" IS NOT NULL)
);
ALTER TABLE "maturity_requests" ADD CONSTRAINT "maturity_requests_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maturity_requests" ADD CONSTRAINT "maturity_requests_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maturity_requests" ADD CONSTRAINT "maturity_requests_requested_package_id_fkey" FOREIGN KEY ("requested_package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maturity_requests" ADD CONSTRAINT "maturity_requests_plan_package_id_fkey" FOREIGN KEY ("plan_package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maturity_requests" ADD CONSTRAINT "maturity_requests_reinvestment_investment_id_fkey" FOREIGN KEY ("reinvestment_investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "maturity_requests_one_open_per_investment" ON "maturity_requests"("investment_id") WHERE "status" IN ('requested', 'plan_confirmed', 'reinvestment_committed');
CREATE UNIQUE INDEX "maturity_requests_reinvestment_investment_id_key" ON "maturity_requests"("reinvestment_investment_id");
CREATE INDEX "maturity_requests_investor_id_idx" ON "maturity_requests"("investor_id");

-- ============================================================ withdrawals (the unused table becomes the principal withdrawal)
ALTER TABLE "withdrawals"
  ADD COLUMN "settlement_id" UUID NOT NULL,
  ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'USD',
  ADD COLUMN "requested_by" UUID,
  ADD COLUMN "approval_request_id" UUID,
  ADD COLUMN "payment_transaction_id" UUID,
  ADD COLUMN "approved_destination" JSONB,
  -- What the approver was shown, and nothing more: the account's id, when its details last changed, the keyed fingerprint (blind index) and the last four characters. No holder, bank name or account number is stored; the destination is read from the encrypted investing account at send time and compared with this fingerprint.
  ADD COLUMN "held_reason" "WithdrawalHoldReason",
  ADD COLUMN "held_note" TEXT,
  ADD COLUMN "held_by" UUID,
  ADD COLUMN "held_at" TIMESTAMP(3),
  ADD COLUMN "returned_at" TIMESTAMP(3),
  ADD COLUMN "paid_date" DATE,
  ADD COLUMN "earmark_ledger_transaction_id" UUID,
  ADD COLUMN "note" TEXT,
  ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL,
  ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL,
  ADD CONSTRAINT "withdrawals_amount_chk" CHECK ("amount" > 0),
  -- Profit leaves through payouts, never through a withdrawal.
  ADD CONSTRAINT "withdrawals_principal_only_chk" CHECK ("kind" = 'principal'),
  ADD CONSTRAINT "withdrawals_held_chk" CHECK (("status" = 'held') = ("held_reason" IS NOT NULL)),
  ADD CONSTRAINT "withdrawals_destination_chk" CHECK ("approved_destination" IS NULL OR (
    jsonb_typeof("approved_destination") = 'object'
    AND ("approved_destination" - 'accountId' - 'detailsChangedAt' - 'hash' - 'accountReference') = '{}'::jsonb
    AND "approved_destination"->>'accountId' IS NOT NULL
    AND "approved_destination"->>'hash' LIKE 'bi1.%'
    AND length(COALESCE("approved_destination"->>'accountReference', '')) <= 8));
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "maturity_settlements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_payment_transaction_id_fkey" FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "withdrawals_payment_transaction_id_key" ON "withdrawals"("payment_transaction_id");
-- One live withdrawal per settlement: rejected and cancelled ones are closed.
CREATE UNIQUE INDEX "withdrawals_one_live_per_settlement" ON "withdrawals"("settlement_id") WHERE "status" IN ('pending_approval', 'approved', 'sent', 'failed', 'held', 'paid');
CREATE INDEX "withdrawals_investment_id_idx" ON "withdrawals"("investment_id");
CREATE INDEX "withdrawals_status_idx" ON "withdrawals"("status");

-- ============================================================ statements: the maturity statement
-- The existing checks stay as they are: a maturity statement names no payout (statements_advice_payout_chk holds) and carries its period, from the activation date to the effective date (statements_period_chk holds). The two additions:
ALTER TABLE "statements" ADD CONSTRAINT "statements_maturity_investment_chk" CHECK ("kind" <> 'maturity' OR "investment_id" IS NOT NULL);
CREATE UNIQUE INDEX "statements_one_maturity_per_investment" ON "statements"("investment_id") WHERE "kind" = 'maturity';
