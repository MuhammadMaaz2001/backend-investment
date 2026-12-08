-- Correction to the prior "move payout cadence from Category to Package" migration
-- (20260907114142) — per corrected product direction, payout cadence was always meant to be a
-- per-CATEGORY property (matches the original reference data: Gold Trading -> half_yearly,
-- Gold Mining -> yearly, Commodity Trading -> quarterly, E-Commerce -> yearly, Real Estate ->
-- yearly), not a per-package one. A package's payout options are now a DERIVED/computed fact
-- (the distinct set of payoutCadence across its allocated categories), not a stored column, so
-- there is nothing to migrate forward from packages.payout_options — it's simply dropped.
--
-- Reuses the existing PayoutFrequency enum (already restored to use by Package.payoutOptions
-- in the prior migration, and by Investment.payoutFrequency) rather than recreating the old,
-- now-dropped PayoutCadence enum — same "don't maintain two identical enums" reasoning as
-- before, just pointed the other direction this time.
--
-- Written by hand (not `prisma migrate dev`'s default diff), same reason as every other
-- migration in this project's history: the harness runs non-interactively, and this tool
-- can't safely auto-generate a backfill value for a new NOT NULL column on existing rows.

-- AlterTable: categories gains payout_cadence back. Existing rows (if any) are backfilled to
-- 'yearly' as a placeholder — same class of judgment call as the tenure-rename migration's
-- "carried over as-is, not guessed at" note: there's no way to recover each category's real
-- original cadence from what's in the DB today (that data was destroyed by the prior
-- migration, by design, at the time). Flagged here so whoever owns any pre-existing category
-- rows knows to double check/correct the value via a normal `PATCH /admin/categories/:id`
-- once the real intended cadence is confirmed, rather than assuming the backfill got it right.
ALTER TABLE "categories" ADD COLUMN "payout_cadence" "PayoutFrequency" NOT NULL DEFAULT 'yearly';
ALTER TABLE "categories" ALTER COLUMN "payout_cadence" DROP DEFAULT;

-- AlterTable: packages loses payout_options entirely — a package's payout options are now
-- computed at read time from its allocated categories' payout_cadence, not stored.
ALTER TABLE "packages" DROP COLUMN "payout_options";
