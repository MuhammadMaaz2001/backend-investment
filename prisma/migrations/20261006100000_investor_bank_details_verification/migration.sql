-- Investor bank details (workstream 6.2): a structured holder name and address on the investing
-- account, when the details last changed, whether Airwallex has validated them, an append-only
-- history with masked values, and the pending change that waits for the investor's emailed code.

-- CreateEnum
CREATE TYPE "BankValidationStatus" AS ENUM ('validated', 'not_validated', 'refused');

-- AlterTable: structured holder name + address, change time, validation state.
-- Existing rows start not_validated and keep NULL details_changed_at (NULL = "last change not
-- recorded"; back-filling created_at would claim a date the details may have changed after).
ALTER TABLE "investing_accounts"
  ADD COLUMN "first_name"          TEXT,
  ADD COLUMN "last_name"           TEXT,
  ADD COLUMN "address_street"      TEXT,
  ADD COLUMN "address_city"        TEXT,
  ADD COLUMN "address_state"       TEXT,
  ADD COLUMN "address_postcode"    TEXT,
  ADD COLUMN "address_country"     VARCHAR(2),
  ADD COLUMN "details_changed_at"  TIMESTAMP(3),
  ADD COLUMN "validation_status"   "BankValidationStatus" NOT NULL DEFAULT 'not_validated',
  ADD COLUMN "validated_at"        TIMESTAMP(3),
  -- A short sentence for the investor when Airwallex refused the details; never a value.
  ADD COLUMN "validation_message"  TEXT;

CREATE INDEX "investing_accounts_validation_status_idx" ON "investing_accounts"("validation_status");

-- CreateEnum
CREATE TYPE "InvestingAccountChangeKind" AS ENUM ('first_entry', 'change');

-- CreateTable: append-only history, masked values only.
CREATE TABLE "investing_account_changes" (
  "id"                   UUID NOT NULL,
  "investing_account_id" UUID NOT NULL,
  "investor_id"          UUID NOT NULL,
  "kind"                 "InvestingAccountChangeKind" NOT NULL,
  "changed_fields"       TEXT[] NOT NULL,
  "old_masked"           JSONB,
  "new_masked"           JSONB NOT NULL,
  "confirmed_by"         UUID NOT NULL,
  "ip"                   TEXT,
  "created_at"           TIMESTAMP(3) NOT NULL,
  CONSTRAINT "investing_account_changes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investing_account_changes_account_fkey" FOREIGN KEY ("investing_account_id") REFERENCES "investing_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "investing_account_changes_investor_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "investing_account_changes_account_idx" ON "investing_account_changes"("investing_account_id", "created_at");

CREATE FUNCTION refuse_account_change_edit() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'investing_account_changes is append-only';
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER investing_account_changes_append_only
  BEFORE UPDATE OR DELETE ON "investing_account_changes"
  FOR EACH ROW EXECUTE FUNCTION refuse_account_change_edit();

-- CreateEnum
CREATE TYPE "InvestingAccountPendingStatus" AS ENUM ('pending', 'confirmed', 'expired', 'superseded', 'cancelled');

-- CreateTable: a change waiting for the investor's emailed code. Applies only on confirmation.
CREATE TABLE "investing_account_pending_changes" (
  "id"                   UUID NOT NULL,
  "investor_id"          UUID NOT NULL,
  -- NULL = first entry (the investor has no account yet).
  "investing_account_id" UUID,
  -- The complete proposed details. Same sensitivity as investing_accounts.bank_details; replaced by
  -- '{}' as soon as the change is no longer pending.
  "proposed"             JSONB NOT NULL,
  -- Whether Airwallex had validated these details when they were submitted.
  "validated"            BOOLEAN NOT NULL DEFAULT false,
  -- HMAC-SHA256 over the row id and the code; the code itself is never stored.
  "code_hash"            TEXT NOT NULL,
  "attempts"             INTEGER NOT NULL DEFAULT 0,
  "sends"                INTEGER NOT NULL DEFAULT 1,
  "last_sent_at"         TIMESTAMP(3) NOT NULL,
  "expires_at"           TIMESTAMP(3) NOT NULL,
  "status"               "InvestingAccountPendingStatus" NOT NULL DEFAULT 'pending',
  "requested_ip"         TEXT,
  "created_at"           TIMESTAMP(3) NOT NULL,
  "resolved_at"          TIMESTAMP(3),
  CONSTRAINT "investing_account_pending_changes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "iapc_investor_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "iapc_account_fkey" FOREIGN KEY ("investing_account_id") REFERENCES "investing_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "iapc_attempts_nonneg" CHECK ("attempts" >= 0)
);

-- At most one live pending change per investor; a new request supersedes the old one.
CREATE UNIQUE INDEX "iapc_one_pending_per_investor" ON "investing_account_pending_changes"("investor_id") WHERE "status" = 'pending';
CREATE INDEX "iapc_status_expires_idx" ON "investing_account_pending_changes"("status", "expires_at");
