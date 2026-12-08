-- An investment cancelled because its owner's account was closed (a draft the investor never finished).
-- Postgres cannot use an enum value in the transaction that adds it, so it lives in its own file.
ALTER TYPE "InvestmentEventType" ADD VALUE 'cancelled_by_account_closure';
