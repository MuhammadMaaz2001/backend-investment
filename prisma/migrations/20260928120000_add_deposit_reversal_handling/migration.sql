-- deposit.reversed handling (see CLAUDE.md's deposit-reversal entry) — written by hand (not
-- `prisma migrate dev`'s default diff), same non-interactive-environment reason as every other
-- migration in this project's history. Each ALTER TYPE ... ADD VALUE is its own statement —
-- Postgres forbids using a newly-added enum value in the same migration that adds it.

-- Reversed before activation: contained entirely within the investor's own pending_deposit/
-- principal accounts (nothing had been deployed yet) — see recordFundsReceivedInTx's own
-- deposit_received postings, which this mirrors back out.
ALTER TYPE "InvestmentStatus" ADD VALUE 'funding_reversed';

-- The inbound payment_transactions row's own terminal state once the bank reverses it.
ALTER TYPE "PaymentTransactionStatus" ADD VALUE 'reversed';

-- Two distinct reconciliation outcomes: a routine reversal before activation (`reversed`,
-- historical-record-only) vs. one that arrives after the investment already activated
-- (`reversed_after_activation`, deliberately NOT ledger-unwound — flagged for manual review).
ALTER TYPE "ReconciliationStatus" ADD VALUE 'reversed';
ALTER TYPE "ReconciliationStatus" ADD VALUE 'reversed_after_activation';

-- When a reconciliation was reversed — kept separate from the existing reconciled_at (which
-- still accurately records when it was ORIGINALLY matched/resolved; that fact isn't erased).
ALTER TABLE "reconciliations" ADD COLUMN "reversed_at" TIMESTAMP(3);
