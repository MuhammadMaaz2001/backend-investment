-- The e-sign builder: the approval entity a template version is published under.
-- (Alone in its file: Postgres cannot use a new enum value in the transaction that adds it.)
ALTER TYPE "ApprovalEntityType" ADD VALUE IF NOT EXISTS 'esign_template';
