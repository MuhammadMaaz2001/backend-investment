-- The receiving bank details move onto the package. Until now there was one global record (the
-- bank_details table, a super_admin's screen, immutable versions); now each package carries its own
-- account, filled in by a catalog admin in the package builder, and a package cannot be published
-- without it. See CLAUDE.md's package bank details entry.
--
-- Hand-written for the same reason as every other migration in this project (no TTY for
-- `prisma migrate dev`).
--
-- DESTRUCTIVE: this drops the bank_details table, including every historical version in it. The
-- investor-facing accounts are copied onto the investments that were shown them first (step 2), so
-- nothing an investor was told is lost; the old versions themselves are not kept, by decision (the
-- global record is removed completely). Packages start with NO bank details, so every package that
-- is published today has to have its account entered before an investor can be shown payment
-- instructions for it.

-- 1. One row per package, same fields as the old global record minus the version bookkeeping. A
--    package's account is edited in place (an investment keeps the copy it was shown, below), so
--    there is no is_current flag, no history and no approval columns. country is required here (it
--    was nullable on old versions only because it was added after the first rows existed).
CREATE TABLE "package_bank_details" (
    "package_id" UUID NOT NULL,
    "bank_name" TEXT NOT NULL,
    "account_name" TEXT NOT NULL,
    "account_number" TEXT,
    "iban" TEXT,
    "swift_bic" TEXT,
    "bank_address" TEXT NOT NULL,
    "city" TEXT,
    "state_province" TEXT,
    "postal_code" TEXT,
    "country" VARCHAR(2) NOT NULL,
    "currency" TEXT NOT NULL,
    "ach_routing_number" TEXT,
    "fedwire_routing_number" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "package_bank_details_pkey" PRIMARY KEY ("package_id")
);

ALTER TABLE "package_bank_details" ADD CONSTRAINT "package_bank_details_package_id_fkey"
FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. What an investment was shown is now a frozen copy of the account on the investment itself,
--    not a pointer to a version row (there are no version rows any more). Copied from the version
--    each investment already points at, so an investor who was already given an account keeps
--    seeing exactly that one. An investment never shown any (null pointer) stays null and is
--    frozen to its package's account on first view, as before.
ALTER TABLE "investments" ADD COLUMN "funding_bank_details" JSONB;

UPDATE "investments" i
SET "funding_bank_details" = jsonb_build_object(
  'bankName', b."bank_name",
  'accountName', b."account_name",
  'accountNumber', b."account_number",
  'iban', b."iban",
  'swiftBic', b."swift_bic",
  'bankAddress', b."bank_address",
  'city', b."city",
  'stateProvince', b."state_province",
  'postalCode', b."postal_code",
  'country', b."country",
  'currency', b."currency",
  'achRoutingNumber', b."ach_routing_number",
  'fedwireRoutingNumber', b."fedwire_routing_number"
)
FROM "bank_details" b
WHERE b."id" = i."bank_details_id";

-- 3. Remove the global record. Dropping the table also drops its one-current partial unique index.
ALTER TABLE "investments" DROP CONSTRAINT "investments_bank_details_id_fkey";
ALTER TABLE "investments" DROP COLUMN "bank_details_id";
DROP TABLE "bank_details";
