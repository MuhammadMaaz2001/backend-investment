-- Move payout cadence from Category (single value) to Package (multiple values), per
-- explicit product direction: a package can offer a mix of payout frequencies (e.g. Gold
-- might offer quarterly/half_yearly/yearly all three), the category itself shouldn't dictate
-- this. This is an intentional deletion of categories.payout_cadence, not a rename — 3
-- existing non-null values are lost by design (this data genuinely no longer applies at the
-- category level; existing packages get payout_options=[] until an admin sets the real
-- options via B4, since there's no way to know what a category's old single cadence value
-- should map to per-package). Written by hand because `prisma migrate dev` refuses to run
-- non-interactively past its data-loss confirmation prompt for the categories column drop.

-- AlterTable: packages gains payout_options (native array of PayoutFrequency, defaults to
-- empty so existing rows don't need a NOT NULL value at add-time).
ALTER TABLE "packages" ADD COLUMN "payout_options" "PayoutFrequency"[] NOT NULL DEFAULT ARRAY[]::"PayoutFrequency"[];

-- AlterTable: categories loses payout_cadence entirely.
ALTER TABLE "categories" DROP COLUMN "payout_cadence";

-- DropEnum: PayoutCadence is now unused (PayoutFrequency, already used by investments, is
-- reused for Package.payoutOptions instead of introducing a third near-duplicate enum).
DROP TYPE "PayoutCadence";
