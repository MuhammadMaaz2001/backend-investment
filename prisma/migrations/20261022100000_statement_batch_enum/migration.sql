-- Slice 7.5: the approval framework gets an entity type for a batch of monthly statements.
-- (Alone in its file: Postgres cannot use a new enum value in the transaction that adds it.)
ALTER TYPE "ApprovalEntityType" ADD VALUE IF NOT EXISTS 'statement_batch';
