-- Rename packages.tenure_months -> packages.tenure_years.
-- Uses RENAME COLUMN (not drop+add) to preserve existing data rather than losing it — a
-- default `prisma migrate dev` diff would have dropped and recreated the column, destroying
-- the 4 non-null rows present in this dev DB at migration time. NOTE: this preserves the raw
-- integer values as-is, it does NOT convert them from a months-count to a years-count (e.g. a
-- row with tenure_months=6 becomes tenure_years=6, not tenure_years=1 or 0.5) — there's no
-- single correct conversion for pre-existing test/demo data whose original intended tenure
-- isn't known here, so semantically-wrong existing values are left for whoever owns that data
-- to correct via a normal PATCH once they know the real intended tenure. See CLAUDE.md.
ALTER TABLE "packages" RENAME COLUMN "tenure_months" TO "tenure_years";
