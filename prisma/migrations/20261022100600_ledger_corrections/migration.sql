-- Manual ledger corrections (phase 1): a correction between BricketX's share and category allocations, approved by a second person.
--
-- A correction is exactly two legs (one debit, one credit) of the same amount. It is recorded here when it is raised, and posted to the ledger as
-- ONE balanced transaction (type ledger_correction, source manual, idempotency key ledger_correction:<id>) only when its approval executes.
-- The ledger tables themselves are not touched by this migration. Prisma has no syntax for the CHECKs, the freeze trigger or the delete trigger
-- below: they exist only here (schema.prisma points at this file).

CREATE TYPE "LedgerCorrectionStatus" AS ENUM ('pending_approval', 'posted', 'rejected', 'withdrawn');

CREATE TABLE "ledger_corrections" (
  "id"                    UUID                     NOT NULL,
  "reference"             TEXT                     NOT NULL,
  "status"                "LedgerCorrectionStatus" NOT NULL DEFAULT 'pending_approval',
  "amount"                DECIMAL(18, 2)           NOT NULL,
  "debit_owner_type"      "LedgerOwnerType"        NOT NULL,
  "debit_owner_id"        UUID                     NOT NULL,
  "debit_account_type"    "LedgerAccountType"      NOT NULL,
  "credit_owner_type"     "LedgerOwnerType"        NOT NULL,
  "credit_owner_id"       UUID                     NOT NULL,
  "credit_account_type"   "LedgerAccountType"      NOT NULL,
  "reason"                TEXT                     NOT NULL,
  "relates_to"            DATE,
  "document_key"          TEXT                     NOT NULL,
  "document_name"         TEXT                     NOT NULL,
  "document_type"         TEXT                     NOT NULL,
  "document_size"         INTEGER                  NOT NULL,
  "requested_by"          UUID                     NOT NULL,
  "approval_request_id"   UUID                     NOT NULL,
  "ledger_transaction_id" UUID,
  "created_at"            TIMESTAMP(3)             NOT NULL,
  "decided_at"            TIMESTAMP(3),
  "posted_at"             TIMESTAMP(3),
  CONSTRAINT "ledger_corrections_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ledger_corrections_reference_key" ON "ledger_corrections" ("reference");
CREATE UNIQUE INDEX "ledger_corrections_ledger_transaction_key" ON "ledger_corrections" ("ledger_transaction_id");
CREATE INDEX "ledger_corrections_status_idx" ON "ledger_corrections" ("status", "created_at");
-- One stored file can support only one correction (a refused upload is deleted, so a file already attached must never be reused).
CREATE UNIQUE INDEX "ledger_corrections_document_unique" ON "ledger_corrections" ("document_key");
-- Each correction points to exactly one real approval request, and an approval request belongs to at most one correction.
CREATE UNIQUE INDEX "ledger_corrections_approval_request_key" ON "ledger_corrections" ("approval_request_id");

ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_requested_by_fkey"
  FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_ledger_transaction_fkey"
  FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The correction row is written BEFORE its approval request is raised (the super admin's raise executes at once and reads the row), so this
-- check is deferred to the end of the transaction: by commit the request must exist, and a correction without one cannot be committed.
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_approval_request_fkey"
  FOREIGN KEY ("approval_request_id") REFERENCES "approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- The only two accounts a correction may touch, held by the database as well as by the application: BricketX's share (the platform's own
-- account, owned by the nil UUID) and a category's allocation. Every other account, and every investor-owned one, is refused here.
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_debit_account_chk" CHECK (
  ("debit_owner_type" = 'platform' AND "debit_owner_id" = '00000000-0000-0000-0000-000000000000' AND "debit_account_type" = 'bricketx_share')
  OR ("debit_owner_type" = 'category' AND "debit_account_type" = 'category_allocation')
);
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_credit_account_chk" CHECK (
  ("credit_owner_type" = 'platform' AND "credit_owner_id" = '00000000-0000-0000-0000-000000000000' AND "credit_account_type" = 'bricketx_share')
  OR ("credit_owner_type" = 'category' AND "credit_account_type" = 'category_allocation')
);
-- Two different accounts: the debit and the credit are never the same account.
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_two_accounts_chk" CHECK (
  NOT ("debit_owner_type" = "credit_owner_type" AND "debit_owner_id" = "credit_owner_id" AND "debit_account_type" = "credit_account_type")
);
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_amount_chk" CHECK ("amount" > 0);
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_reference_chk" CHECK ("reference" ~ '^LC-[0-9A-Z]{8}$');
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_reason_chk" CHECK (length(btrim("reason")) >= 10);
-- The supporting document is required: a real type, a real size, a name, and the folder this feature mints.
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_document_chk" CHECK (
  "document_key" LIKE 'ledger-correction-documents/%'
  AND length("document_name") BETWEEN 1 AND 255
  AND "document_type" IN ('application/pdf', 'image/jpeg', 'image/png')
  AND "document_size" > 0
);
-- Posted if and only if it points at its ledger transaction and says when.
ALTER TABLE "ledger_corrections" ADD CONSTRAINT "ledger_corrections_posted_chk" CHECK (
  (("status" = 'posted') = ("ledger_transaction_id" IS NOT NULL))
  AND (("status" = 'posted') = ("posted_at" IS NOT NULL))
);

-- What was asked is evidence and never changes: the legs, the amount, the reason, the document, who asked and the approval request. A decided
-- correction (posted, rejected, withdrawn) is not changed at all. Only a pending one moves to a decided state.
CREATE FUNCTION "refuse_ledger_correction_change"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" <> 'pending_approval' THEN
    RAISE EXCEPTION 'A decided ledger correction cannot be changed';
  END IF;
  IF OLD."reference" IS DISTINCT FROM NEW."reference"
    OR OLD."amount" IS DISTINCT FROM NEW."amount"
    OR OLD."debit_owner_type" IS DISTINCT FROM NEW."debit_owner_type"
    OR OLD."debit_owner_id" IS DISTINCT FROM NEW."debit_owner_id"
    OR OLD."debit_account_type" IS DISTINCT FROM NEW."debit_account_type"
    OR OLD."credit_owner_type" IS DISTINCT FROM NEW."credit_owner_type"
    OR OLD."credit_owner_id" IS DISTINCT FROM NEW."credit_owner_id"
    OR OLD."credit_account_type" IS DISTINCT FROM NEW."credit_account_type"
    OR OLD."reason" IS DISTINCT FROM NEW."reason"
    OR OLD."relates_to" IS DISTINCT FROM NEW."relates_to"
    OR OLD."document_key" IS DISTINCT FROM NEW."document_key"
    OR OLD."document_name" IS DISTINCT FROM NEW."document_name"
    OR OLD."document_type" IS DISTINCT FROM NEW."document_type"
    OR OLD."document_size" IS DISTINCT FROM NEW."document_size"
    OR OLD."requested_by" IS DISTINCT FROM NEW."requested_by"
    OR OLD."approval_request_id" IS DISTINCT FROM NEW."approval_request_id"
    OR OLD."created_at" IS DISTINCT FROM NEW."created_at"
  THEN
    RAISE EXCEPTION 'What a ledger correction asked for cannot be changed once it is recorded';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ledger_corrections_frozen" BEFORE UPDATE ON "ledger_corrections"
  FOR EACH ROW EXECUTE FUNCTION "refuse_ledger_correction_change"();

-- A correction is a record of a decision about the ledger: it is never deleted. Undoing one is a new, opposite correction.
CREATE FUNCTION "refuse_ledger_correction_delete"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'A ledger correction cannot be deleted';
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ledger_corrections_no_delete" BEFORE DELETE ON "ledger_corrections"
  FOR EACH ROW EXECUTE FUNCTION "refuse_ledger_correction_delete"();
