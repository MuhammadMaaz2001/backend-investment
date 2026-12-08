-- Slice 3, 6.2 "Invest flow data" — the fields the Master Investment Management and
-- Participation Agreement needs that onboarding doesn't collect today. See CLAUDE.md's
-- invest-flow-data entry for the full design writeup (where each field lives and why).
--
-- Purely additive: investments/investing_accounts have 0 rows in dev today (confirmed before
-- writing this), so internal_ref can go straight to NOT NULL UNIQUE with no backfill. Every
-- other column is nullable, no backfill needed either.
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history.

-- CreateEnum
CREATE TYPE "IdentityDocumentType" AS ENUM ('passport', 'national_id');

-- AlterTable: investor_profiles — "current", mutable, carry-forward identity + next-of-kin
ALTER TABLE "investor_profiles"
  ADD COLUMN "identity_document_type" "IdentityDocumentType",
  ADD COLUMN "identity_document_number" TEXT,
  ADD COLUMN "next_of_kin_name" TEXT,
  ADD COLUMN "next_of_kin_relationship" TEXT,
  ADD COLUMN "next_of_kin_phone" TEXT,
  ADD COLUMN "next_of_kin_email" TEXT,
  ADD COLUMN "next_of_kin_address" TEXT;

-- AlterTable: investing_accounts — createdAt for "most recently created" ordering
ALTER TABLE "investing_accounts"
  ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable: packages — per-package investment disclaimer, authored by an admin
ALTER TABLE "packages"
  ADD COLUMN "disclaimer_text" TEXT;

-- AlterTable: investments — one-time facts (no "current" analog) + a frozen snapshot of
-- whatever was used to fill a specific signed agreement.
ALTER TABLE "investments"
  ADD COLUMN "internal_ref" TEXT,
  ADD COLUMN "chosen_tenure_years" INTEGER,
  ADD COLUMN "professional_declaration_accepted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "professional_declaration_accepted_at" TIMESTAMP(3),
  ADD COLUMN "disclaimer_accepted_text" TEXT,
  ADD COLUMN "disclaimer_accepted_at" TIMESTAMP(3),
  ADD COLUMN "agreement_party_snapshot" JSONB;

-- internal_ref is added nullable above (ALTER TABLE ADD COLUMN NOT NULL has no default we'd
-- want every future row to share), then tightened to NOT NULL UNIQUE here — safe because the
-- table has 0 rows today, confirmed before writing this migration.
ALTER TABLE "investments" ALTER COLUMN "internal_ref" SET NOT NULL;
CREATE UNIQUE INDEX "investments_internal_ref_key" ON "investments"("internal_ref");

-- Backs investments/service.ts's generateInvestmentReference() — a plain Postgres sequence is
-- atomic under concurrent access (nextval() never returns the same value twice, no locking
-- contention), which is what "unique, sequential, safe under concurrent commits" needs.
-- Starting at 100001 so every reference is a consistent 6+ digit number from the first one.
CREATE SEQUENCE "investment_reference_seq" START WITH 100001;
