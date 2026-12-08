-- Admin-managed receiving bank details (see CLAUDE.md's bank-details entry) route every change
-- through the maker-checker framework as a real ApprovalRequest row (entityType="bank_details",
-- action="update") — same precedent as 'refund' and 'reconciliation' before it: framework-only,
-- no data migration needed (0 existing approval_requests rows reference this value, since it
-- didn't exist until this task).
--
-- Must be its own migration/transaction — Postgres forbids using a newly-added enum value in the
-- same transaction/migration that adds it. Written by hand (not `prisma migrate dev`'s default
-- diff) — same non-interactive-environment reason as every other migration in this project.
ALTER TYPE "ApprovalEntityType" ADD VALUE 'bank_details';
