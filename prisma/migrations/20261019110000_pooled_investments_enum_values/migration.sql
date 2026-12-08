-- Pooled investments: new enum values. Postgres cannot use an enum value in the transaction that adds it, so they live in their own file; the tables that use them are in the next migration.
ALTER TYPE "ApprovalEntityType" ADD VALUE 'investment_pool';

ALTER TYPE "InvestmentEventType" ADD VALUE 'pool_approval_withdrawn';
