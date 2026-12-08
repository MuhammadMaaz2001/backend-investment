-- Payouts (Slice 4, 6.3). Prisma's schema has no syntax for the partial unique indexes, the CHECK constraints or
-- the trigger below, so they exist only here (schema.prisma points at this file).

-- Nothing has ever written payouts (the old shape, one payout per distribution, was never used); refuse to
-- reshape it if something has.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "payouts") THEN
    RAISE EXCEPTION 'payouts already holds rows; this migration reshapes it and expects none';
  END IF;
END $$;

CREATE TYPE "PayoutBatchStatus" AS ENUM ('draft', 'pending_approval', 'approved', 'rejected', 'withdrawn');
CREATE TYPE "PayoutBuildSource" AS ENUM ('scheduled', 'manual');
CREATE TYPE "PayoutHoldReason" AS ENUM (
  'no_bank_account',
  'bank_details_incomplete',
  'bank_not_validated',
  'bank_details_refused',
  'bank_details_changed',
  'returned_by_bank',
  'compliance',
  'admin_hold',
  'investment_not_payable',
  'amount_over_cap'
);

-- ============================================================ batches
CREATE TABLE "payout_batches" (
  "id" UUID NOT NULL,
  "reference" TEXT NOT NULL,
  "status" "PayoutBatchStatus" NOT NULL DEFAULT 'draft',
  "as_of_date" DATE NOT NULL,
  "minimum_payout" DECIMAL(18,2) NOT NULL,
  "build_source" "PayoutBuildSource" NOT NULL,
  "built_by" UUID,
  "approval_request_id" UUID,
  "raised_by" UUID,
  "raised_at" TIMESTAMP(3),
  "decided_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "payout_batches_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "payout_batches_reference_key" ON "payout_batches"("reference");
-- One open draft at a time: a run refreshes it instead of making a second one.
CREATE UNIQUE INDEX "payout_batches_one_draft" ON "payout_batches" ((true)) WHERE "status" = 'draft';

-- ============================================================ payouts (one line per investment per batch)
ALTER TABLE "payouts"
  DROP COLUMN "distribution_id",
  DROP COLUMN "amount",
  DROP COLUMN "scheduled_date",
  DROP COLUMN "method",
  ADD COLUMN "investment_id" UUID NOT NULL,
  ADD COLUMN "batch_id" UUID,
  ADD COLUMN "cadence_end" DATE NOT NULL,
  ADD COLUMN "is_final" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "covered_from" DATE NOT NULL,
  ADD COLUMN "covered_through" DATE NOT NULL,
  ADD COLUMN "gross_amount" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "tax_withheld" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "net_amount" DECIMAL(18,2) NOT NULL,
  ADD COLUMN "payable_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN "held_reason" "PayoutHoldReason",
  ADD COLUMN "held_note" TEXT,
  ADD COLUMN "held_by" UUID,
  ADD COLUMN "held_at" TIMESTAMP(3),
  ADD COLUMN "returned_at" TIMESTAMP(3),
  ADD COLUMN "approved_destination" JSONB,
  ADD COLUMN "payment_transaction_id" UUID,
  ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL,
  ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL,
  ADD CONSTRAINT "payouts_amounts_chk" CHECK ("gross_amount" >= 0 AND "tax_withheld" >= 0 AND "net_amount" = "gross_amount" - "tax_withheld"),
  -- Withholding is zero until tax advisors give rates and a tax liability account is designed; dropped then.
  ADD CONSTRAINT "payouts_no_tax_yet_chk" CHECK ("tax_withheld" = 0),
  ADD CONSTRAINT "payouts_payable_chk" CHECK ("payable_amount" >= 0 AND "payable_amount" <= "gross_amount"),
  ADD CONSTRAINT "payouts_held_chk" CHECK (("status" = 'held') = ("held_reason" IS NOT NULL)),
  ADD CONSTRAINT "payouts_covered_chk" CHECK ("covered_from" <= "covered_through");

ALTER TABLE "payouts" ADD CONSTRAINT "payouts_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "payout_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_payment_transaction_id_fkey" FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ONE open line per investment: nothing can pay the same distributions twice. `paid` and `cancelled` are closed.
CREATE UNIQUE INDEX "payouts_one_open_per_investment" ON "payouts"("investment_id")
  WHERE "status" IN ('scheduled', 'pending_approval', 'approved', 'held', 'sent', 'failed');
CREATE INDEX "payouts_batch_id_idx" ON "payouts"("batch_id");
CREATE INDEX "payouts_status_idx" ON "payouts"("status");
CREATE INDEX "payouts_investment_id_idx" ON "payouts"("investment_id");

-- ============================================================ distributions point at the payout that carries them
ALTER TABLE "distributions" ADD COLUMN "payout_id" UUID;
ALTER TABLE "distributions" ADD CONSTRAINT "distributions_payout_id_fkey" FOREIGN KEY ("payout_id") REFERENCES "payouts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "distributions_payout_id_idx" ON "distributions"("payout_id");

-- Only a distribution's status, its reversal and now its payout may ever change, and it is never deleted. The
-- payout may be set once (NULL -> id) and cleared (id -> NULL, a batch rejected or withdrawn); never moved
-- from one payout straight to another.
CREATE OR REPLACE FUNCTION "distributions_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A distribution cannot be deleted; reverse its period instead';
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'reversal_ledger_transaction_id' - 'reversed_at' - 'payout_id')
     IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'reversal_ledger_transaction_id' - 'reversed_at' - 'payout_id') THEN
    RAISE EXCEPTION 'A distribution''s figures cannot be changed; reverse its period instead';
  END IF;
  IF NEW."payout_id" IS DISTINCT FROM OLD."payout_id" AND NEW."payout_id" IS NOT NULL AND OLD."payout_id" IS NOT NULL THEN
    RAISE EXCEPTION 'A distribution already belongs to a payout';
  END IF;
  RETURN NEW;
END $$;

-- ============================================================ settings (singleton)
-- No row means the defaults: a minimum payout of 50.00, and sending on outside production / off in production.
CREATE TABLE "payout_settings" (
  "id" BOOLEAN NOT NULL DEFAULT true,
  "minimum_payout" DECIMAL(18,2),
  "sending_enabled" BOOLEAN,
  "updated_by" UUID NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "payout_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payout_settings_singleton_chk" CHECK ("id"),
  CONSTRAINT "payout_settings_minimum_chk" CHECK ("minimum_payout" IS NULL OR "minimum_payout" >= 0)
);
