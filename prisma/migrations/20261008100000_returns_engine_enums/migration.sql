-- The returns engine, part 1 of 2: the new enum values. A new value cannot be used in the transaction that
-- adds it, so everything that refers to them is in the next migration (the same split as
-- 20261007100100_refund_returned_status).

-- Buffer (profit above an investment's cap, held for the investor), advance (what BricketX has advanced
-- and not yet recovered) and BricketX's own money put into the pool for an advance.
ALTER TYPE "LedgerAccountType" ADD VALUE 'profit_buffer';
ALTER TYPE "LedgerAccountType" ADD VALUE 'payout_advance';
ALTER TYPE "LedgerAccountType" ADD VALUE 'bricketx_funding';

ALTER TYPE "ApprovalEntityType" ADD VALUE 'profit_period';

ALTER TYPE "ProfitPeriodStatus" ADD VALUE 'pending_approval';
ALTER TYPE "ProfitPeriodStatus" ADD VALUE 'reversed';

ALTER TYPE "DistributionStatus" ADD VALUE 'reversed';
