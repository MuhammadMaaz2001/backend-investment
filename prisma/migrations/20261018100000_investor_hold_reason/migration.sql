-- What the investor is told when a person holds their withdrawal or payout: a pick from a fixed list, never the admin's own note.
-- The note stays in held_note (admin only). The column is set when a person places the hold and cleared when it is released.
CREATE TYPE "InvestorHoldReason" AS ENUM ('bank_details_being_checked', 'documents_needed', 'compliance_review', 'other');

ALTER TABLE "withdrawals" ADD COLUMN "held_investor_reason" "InvestorHoldReason";
ALTER TABLE "payouts" ADD COLUMN "held_investor_reason" "InvestorHoldReason";
