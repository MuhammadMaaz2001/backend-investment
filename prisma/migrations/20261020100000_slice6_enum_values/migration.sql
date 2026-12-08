-- Slice 6 (agents and commissions): a new enum value. Postgres cannot use an enum value in the transaction that adds it, so it lives in its own file; the tables that use it are in the next migration.
ALTER TYPE "ApprovalEntityType" ADD VALUE 'agent_referral';
