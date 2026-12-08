-- Refunds: money sent back out through Airwallex (Slice 3, 6.8a — see CLAUDE.md's refunds entry).
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history. That matters here in particular:
-- the diff engine would turn the account-type rename below into a DROP + ADD.
--
-- Nothing in this migration touches existing rows except renaming one enum label (Postgres
-- rewrites the label in place; every ledger_accounts row that used it keeps its balance and
-- postings). No data is moved, deleted, or backfilled.

-- 1. The ledger account that carries BricketX's own bank charges now carries two kinds — a short
--    deposit topped up at activation, and the fee on an outgoing transfer — so its name changes.
ALTER TYPE "LedgerAccountType" RENAME VALUE 'bricketx_shortfall_expense' TO 'bricketx_bank_fee_expense';

-- 2. Enum values the refund flow needs. ApprovalEntityType already has 'refund' (added earlier for
--    the maker-checker framework) — confirmed, so it is not touched. Each is its own statement:
--    Postgres forbids using a newly added enum value in the migration that adds it, and nothing
--    below uses any of them.
ALTER TYPE "LedgerSourceType" ADD VALUE 'refund';
ALTER TYPE "SettlesType" ADD VALUE 'refund';
ALTER TYPE "PaymentTransactionStatus" ADD VALUE 'submitted';
ALTER TYPE "ReconciliationStatus" ADD VALUE 'refunded';

-- 3. New enums for the refund business row.
CREATE TYPE "RefundSource" AS ENUM ('reconciliation', 'investment');
CREATE TYPE "RefundStatus" AS ENUM ('pending_approval', 'rejected', 'queued', 'failed', 'sent', 'completed', 'cancelled');

-- 4. payment_transactions: what an outbound payment needs (all nullable / defaulted; inbound rows
--    are untouched). request_id is the idempotency key sent to Airwallex; the partial unique index
--    on airwallex_ref for outbound rows lets a settlement webhook find its row and stops one
--    Airwallex transfer being attached to two payments. (The existing inbound index only covers
--    direction = 'inbound', so the two id spaces can never collide.)
ALTER TABLE "payment_transactions"
  ADD COLUMN "request_id" TEXT,
  ADD COLUMN "send_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "send_claimed_at" TIMESTAMP(3),
  ADD COLUMN "failure_reason" TEXT,
  ADD COLUMN "failed_at" TIMESTAMP(3),
  ADD COLUMN "submitted_at" TIMESTAMP(3),
  ADD COLUMN "completed_at" TIMESTAMP(3),
  ADD COLUMN "destination" JSONB;

CREATE UNIQUE INDEX "payment_transactions_request_id_key" ON "payment_transactions"("request_id");

CREATE UNIQUE INDEX "payment_transactions_airwallex_ref_outbound_key"
  ON "payment_transactions"("airwallex_ref")
  WHERE "direction" = 'outbound' AND "airwallex_ref" IS NOT NULL;

-- 5. refunds.
CREATE TABLE "refunds" (
  "id" UUID NOT NULL,
  "source" "RefundSource" NOT NULL,
  "status" "RefundStatus" NOT NULL DEFAULT 'pending_approval',
  "reconciliation_id" UUID,
  "investment_id" UUID,
  "investor_id" UUID,
  "amount" DECIMAL(18,2) NOT NULL,
  "currency" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "destination" JSONB NOT NULL,
  "approval_request_id" UUID,
  "requested_by" UUID NOT NULL,
  "payment_transaction_id" UUID,
  "investment_status_before" "InvestmentStatus",
  "reconciliation_status_before" "ReconciliationStatus",
  "created_at" TIMESTAMP(3) NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "refunds_payment_transaction_id_key" ON "refunds"("payment_transaction_id");
CREATE INDEX "refunds_status_idx" ON "refunds"("status");

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_reconciliation_id_fkey" FOREIGN KEY ("reconciliation_id") REFERENCES "reconciliations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "refunds_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "refunds_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "refunds_payment_transaction_id_fkey" FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One active refund per deposit, and one per investment for refunds raised against an investment.
-- "Active" is anything except rejected or cancelled. These are what make a double-click, or two
-- admins raising the same refund at once, a refusal rather than two transfers.
CREATE UNIQUE INDEX "refunds_one_active_per_reconciliation"
  ON "refunds"("reconciliation_id")
  WHERE "reconciliation_id" IS NOT NULL AND "status" NOT IN ('rejected', 'cancelled');

CREATE UNIQUE INDEX "refunds_one_active_per_investment"
  ON "refunds"("investment_id")
  WHERE "source" = 'investment' AND "investment_id" IS NOT NULL AND "status" NOT IN ('rejected', 'cancelled');
