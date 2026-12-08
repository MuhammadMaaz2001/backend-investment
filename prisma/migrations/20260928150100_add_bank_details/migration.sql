-- Admin-managed receiving bank details — moves BricketX's own receiving bank account out of
-- env vars (BANK_* in config/env.ts) into the database, so a super_admin can change them at
-- runtime through the maker-checker approval framework instead of a developer editing env vars
-- and restarting. See CLAUDE.md's bank-details entry for the full design.
--
-- Every row is an IMMUTABLE version (never UPDATEd after creation) — a "change" inserts a new
-- row and flips is_current from the old row to the new one inside one transaction. This is what
-- makes the full history readable forever with no separate audit/history table: the rows ARE
-- the history. proposed_by/approved_by/approval_request_id are null only on the very first row,
-- which is seeded lazily from the BANK_* env vars on first read (bankDetails/service.ts) rather
-- than by this migration itself — this migration has no way to read application env vars, and a
-- lazy per-environment seed means dev/test/prod each bootstrap from their OWN BANK_* values with
-- no manual step required, exactly as CLAUDE.md's Testing section already expects of every new
-- table ("nothing here needs a manual step").
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project.

CREATE TABLE "bank_details" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "bank_name" TEXT NOT NULL,
    "account_name" TEXT NOT NULL,
    "account_number" TEXT,
    "iban" TEXT,
    "swift_bic" TEXT,
    "bank_address" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "ach_routing_number" TEXT,
    "fedwire_routing_number" TEXT,
    "is_current" BOOLEAN NOT NULL DEFAULT false,
    "proposed_by" UUID,
    "approved_by" UUID,
    "approval_request_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bank_details_pkey" PRIMARY KEY ("id")
);

-- Exactly one row may ever be current at a time — the DB-level backstop behind the application
-- flipping this inside a single transaction (see confirmBankDetailsUpdate in
-- bankDetails/service.ts). No representation in the Prisma schema DSL (as of Prisma 7) — same
-- precedent as investments_one_draft_per_investor_package and every other partial unique index
-- in this project's history.
CREATE UNIQUE INDEX "bank_details_one_current"
ON "bank_details" ("is_current")
WHERE "is_current" = true;

-- Which version of the bank details an investment was shown at first funding-instructions read
-- — frozen from then on, see the column comment in schema.prisma and CLAUDE.md's bank-details
-- entry. Additive, nullable, zero backfill needed here: getFundingInstructions itself lazily
-- backfills any investment that reaches this code with bank_details_id still null (whether it's
-- a brand-new investment or one that was already showing funding instructions from the old
-- env-var system before this migration ran) to whichever row is current at that moment.
ALTER TABLE "investments" ADD COLUMN "bank_details_id" UUID;

ALTER TABLE "investments" ADD CONSTRAINT "investments_bank_details_id_fkey"
FOREIGN KEY ("bank_details_id") REFERENCES "bank_details"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
