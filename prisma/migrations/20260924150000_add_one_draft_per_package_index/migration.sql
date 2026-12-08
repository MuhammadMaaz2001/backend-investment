-- Slice 3, 6.3 "Commit" — enforces at the DB level that an investor can hold at most one
-- DRAFT investment per package (see CLAUDE.md's commit entry: "two drafts against the same
-- package probably is not [legitimate]"). Once an investment moves past draft (docs_signed
-- onward), it no longer counts against this — a second, distinct subscription to the same
-- package is legitimate (Clause 5.1: each package subscription is its own investment).
--
-- A partial/filtered unique index has no representation in the Prisma schema DSL (as of
-- Prisma 7), so this exists only in migration SQL — schema.prisma carries a comment pointing
-- here. investments/service.ts's commit() checks for an existing draft up front (the normal
-- path — see the "resume" design in CLAUDE.md), but this index is what makes that check
-- actually safe under a race (two concurrent commits for the same investor+package): the
-- loser's INSERT hits this constraint and commit() catches the P2002 to return the winner's
-- row instead of a raw 500.
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history.

CREATE UNIQUE INDEX "investments_one_draft_per_investor_package"
ON "investments" ("investor_id", "package_id")
WHERE "status" = 'draft';
