-- Slice 5 (maturity): new enum values. Postgres cannot use an enum value in the transaction that adds it, so they live in their own file; the tables and indexes that use them are in the next migration.
ALTER TYPE "InvestmentEventType" ADD VALUE 'matured';
ALTER TYPE "InvestmentEventType" ADD VALUE 'early_exit_effective';
ALTER TYPE "InvestmentEventType" ADD VALUE 'closed_out';
ALTER TYPE "InvestmentEventType" ADD VALUE 'reopened_after_return';
ALTER TYPE "InvestmentEventType" ADD VALUE 'funded_from_principal';
ALTER TYPE "LedgerSourceType" ADD VALUE 'settlement';
ALTER TYPE "ApprovalEntityType" ADD VALUE 'maturity_settlement';
ALTER TYPE "ApprovalEntityType" ADD VALUE 'early_exit';
ALTER TYPE "WithdrawalStatus" ADD VALUE 'sent';
ALTER TYPE "WithdrawalStatus" ADD VALUE 'failed';
ALTER TYPE "WithdrawalStatus" ADD VALUE 'held';
ALTER TYPE "WithdrawalStatus" ADD VALUE 'cancelled';
