-- Payouts (Slice 4, 6.3): the enum values the next migration uses. Postgres cannot use a value added in the
-- same transaction that added it, so they live in their own file (as 20261008100000_returns_engine_enums does).

-- Existing PayoutStatus: scheduled, pending_approval, approved, paid, failed.
--   scheduled        built into a draft batch (or released and waiting for the next one)
--   pending_approval the batch was raised
--   approved         the batch was approved; the transfer is queued and unsent
--   sent             Airwallex accepted the transfer
--   paid             the settlement webhook arrived
--   held / cancelled see the payouts entry in CLAUDE.md
ALTER TYPE "PayoutStatus" ADD VALUE 'held';
ALTER TYPE "PayoutStatus" ADD VALUE 'sent';
ALTER TYPE "PayoutStatus" ADD VALUE 'cancelled';

ALTER TYPE "ApprovalEntityType" ADD VALUE 'payout_batch';

-- An approved payout transfer that was never sent because the check made just before sending held its line.
ALTER TYPE "PaymentTransactionStatus" ADD VALUE 'cancelled';
