-- Slice 3, 6.6 "Ledger core" — the engine only (no business events post yet). See CLAUDE.md's
-- ledger-core entry for the full design writeup.
--
-- Purely additive: ledger_accounts/ledger_transactions/ledger_postings have 0 rows in dev
-- today (confirmed before writing this migration — nothing has ever posted to them), so
-- idempotency_key/created_at can go straight to NOT NULL with no backfill.
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history.

-- 1. Accounts are "created on demand" — this unique index is what makes that a DB-level
--    guarantee under concurrency (ledger/accounts.ts does INSERT ... ON CONFLICT DO NOTHING
--    against it via Prisma's createManyAndReturn + skipDuplicates), not an application-level
--    check-then-create race.
CREATE UNIQUE INDEX "ledger_accounts_owner_type_owner_id_account_type_currency_key"
  ON "ledger_accounts"("owner_type", "owner_id", "account_type", "currency");

-- 2. Idempotency key: postTransaction()'s single source of "have I already posted this
--    logical event". Same insert-or-detect-existing pattern as the account index above.
ALTER TABLE "ledger_transactions"
  ADD COLUMN "idempotency_key" TEXT NOT NULL,
  ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL;

CREATE UNIQUE INDEX "ledger_transactions_idempotency_key_key"
  ON "ledger_transactions"("idempotency_key");

ALTER TABLE "ledger_postings"
  ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL;

-- 3. The permanent guard: a DEFERRED constraint trigger that refuses, at COMMIT time, to let
--    any transaction_id's postings leave the database unbalanced (sum(debit) <> sum(credit)).
--    DEFERRABLE INITIALLY DEFERRED means it fires once, after every posting in the enclosing
--    prisma.$transaction has been written (not after each individual INSERT, which would see
--    a transaction as "unbalanced" the instant its first leg lands and reject legitimate
--    multi-posting writes). This is a backstop BEHIND ledger.service.postTransaction()'s own
--    application-level balance check — it exists so that even a future bug, a raw script, or a
--    migration that bypasses postTransaction() entirely still cannot leave an unbalanced
--    transaction committed. It also re-validates on UPDATE/DELETE, since postings are meant to
--    be insert-only/immutable and any attempt to mutate one after the fact must not silently
--    unbalance its transaction.
CREATE OR REPLACE FUNCTION check_ledger_transaction_balanced() RETURNS TRIGGER AS $$
DECLARE
  tx_id UUID;
  total_debits NUMERIC;
  total_credits NUMERIC;
BEGIN
  IF TG_OP = 'DELETE' THEN
    tx_id := OLD.transaction_id;
  ELSE
    tx_id := NEW.transaction_id;
  END IF;

  SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'debit'), 0),
         COALESCE(SUM(amount) FILTER (WHERE direction = 'credit'), 0)
  INTO total_debits, total_credits
  FROM "ledger_postings"
  WHERE transaction_id = tx_id;

  IF total_debits <> total_credits THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced (debits=%, credits=%)', tx_id, total_debits, total_credits
      USING ERRCODE = 'check_violation';
  END IF;

  -- An UPDATE that moves a posting to a different transaction_id would otherwise leave the
  -- OLD transaction's balance unchecked (only NEW.transaction_id was validated above).
  IF TG_OP = 'UPDATE' AND OLD.transaction_id <> NEW.transaction_id THEN
    SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'debit'), 0),
           COALESCE(SUM(amount) FILTER (WHERE direction = 'credit'), 0)
    INTO total_debits, total_credits
    FROM "ledger_postings"
    WHERE transaction_id = OLD.transaction_id;

    IF total_debits <> total_credits THEN
      RAISE EXCEPTION 'ledger transaction % is unbalanced (debits=%, credits=%)', OLD.transaction_id, total_debits, total_credits
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NULL; -- result ignored for an AFTER trigger
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "ledger_postings_balanced"
  AFTER INSERT OR UPDATE OR DELETE ON "ledger_postings"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_ledger_transaction_balanced();
