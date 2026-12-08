-- An individual investor can correct the details printed on their agreement while signing it, and
-- the correction is stored on their own profile. Address and tax id had no home there (they only
-- existed inside the KYC records, which stay exactly as compliance approved them), so they get
-- their own nullable columns. Null = never corrected: the agreement keeps printing the KYC value.
--
-- Written by hand — same non-interactive-environment reason as every other migration here.

ALTER TABLE "investor_profiles" ADD COLUMN "address" TEXT;
ALTER TABLE "investor_profiles" ADD COLUMN "tax_id" TEXT;
