-- Quarterly and annual statements: a weekly batch kind, and the series a batch belongs to.
-- (Alone in its file: Postgres cannot use a new enum value in the transaction that adds it.)
ALTER TYPE "StatementBatchKind" ADD VALUE IF NOT EXISTS 'periodic';
CREATE TYPE "StatementBatchSeries" AS ENUM ('monthly', 'periodic');
