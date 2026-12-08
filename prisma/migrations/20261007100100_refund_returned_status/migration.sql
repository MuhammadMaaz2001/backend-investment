-- A refund whose transfer was reported delivered and then failed anyway (typically a bank return).
-- Its postings are reversed and the money is where it was before the refund, so a new refund may be
-- raised: `returned` therefore does not count as "active" for the one-active-refund guards.
ALTER TYPE "RefundStatus" ADD VALUE 'returned';
-- The investment's own history records the restore this causes.
ALTER TYPE "InvestmentEventType" ADD VALUE 'refund_returned';

-- The three guards, re-created. "Active" is now spelled out as the statuses that hold the money
-- (rather than "anything but rejected or cancelled"), which also keeps this migration from having to
-- use the new enum value in the same transaction that adds it.
DROP INDEX "refunds_one_active_per_reconciliation";
DROP INDEX "refunds_one_active_per_investment";
DROP INDEX "refunds_one_active_per_overpayment";

CREATE UNIQUE INDEX "refunds_one_active_per_reconciliation"
  ON "refunds"("reconciliation_id")
  WHERE "reconciliation_id" IS NOT NULL AND "status" IN ('pending_approval', 'queued', 'failed', 'sent', 'completed');

CREATE UNIQUE INDEX "refunds_one_active_per_investment"
  ON "refunds"("investment_id")
  WHERE "source" = 'investment' AND "investment_id" IS NOT NULL AND "status" IN ('pending_approval', 'queued', 'failed', 'sent', 'completed');

CREATE UNIQUE INDEX "refunds_one_active_per_overpayment"
  ON "refunds"("investment_id")
  WHERE "source" = 'overpayment' AND "investment_id" IS NOT NULL AND "status" IN ('pending_approval', 'queued', 'failed', 'sent', 'completed');
