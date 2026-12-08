-- ledger_transactions and ledger_postings are append-only: a booking is never edited or deleted, it is reversed by a new one.
-- (Balances live on ledger_accounts, which stays updatable.)
CREATE FUNCTION refuse_ledger_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: a booking is corrected by a new entry, never edited or deleted', TG_TABLE_NAME;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_transactions_append_only
  BEFORE UPDATE OR DELETE ON "ledger_transactions"
  FOR EACH ROW EXECUTE FUNCTION refuse_ledger_change();

CREATE TRIGGER ledger_postings_append_only
  BEFORE UPDATE OR DELETE ON "ledger_postings"
  FOR EACH ROW EXECUTE FUNCTION refuse_ledger_change();
