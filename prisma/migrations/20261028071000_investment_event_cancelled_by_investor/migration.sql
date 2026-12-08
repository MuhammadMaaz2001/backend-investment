-- A draft investment cancelled by its own investor, before signing and before any money moved.
-- Postgres cannot use an enum value in the transaction that adds it, so it lives in its own file.
ALTER TYPE "InvestmentEventType" ADD VALUE 'cancelled_by_investor';
