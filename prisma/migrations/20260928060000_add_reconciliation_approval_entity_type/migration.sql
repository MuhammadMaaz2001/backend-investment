-- Manual reconciliation matching now routes through the maker-checker framework (see CLAUDE.md's
-- manual-match entry) — a proposed match is a real ApprovalRequest row (entityType="reconciliation",
-- action="manual_match"), so ApprovalEntityType needs a value for it. Same precedent as the
-- 'refund' value added for 6.8a: framework-only, no data migration needed (0 existing
-- approval_requests rows reference this value, since it didn't exist until this task).
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history. Must be its own statement — Postgres
-- forbids using a newly-added enum value in the same transaction/migration that adds it.
ALTER TYPE "ApprovalEntityType" ADD VALUE 'reconciliation';
