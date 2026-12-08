-- Historical performance on package pages: the approval entity a year's figure is published under.
-- (Alone in its file: Postgres cannot use a new enum value in the transaction that adds it.)
ALTER TYPE "ApprovalEntityType" ADD VALUE IF NOT EXISTS 'package_performance';
