-- Statements (Slice 4, 6.5): the enum value the next migration uses. Postgres cannot use a value added in the same
-- transaction that added it, so it lives in its own file (as 20261009100000_payouts_enums does).

-- Existing StatementKind: monthly, quarterly, annual, maturity, transaction_ledger, profit_distribution.
--   payout_advice      one per paid payout, generated when the payout is paid
--   transaction_ledger an account statement for a date range the investor asked for (cash entries only)
-- The other values are kept for the scheduled and maturity statements of later slices; profit_distribution is not used.
ALTER TYPE "StatementKind" ADD VALUE 'payout_advice';
