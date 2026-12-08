-- Indexes for reading the general ledger (journal by date, one account's postings, a source's transactions) and for the deferred balance
-- trigger, which reads every posting of a transaction by transaction_id once per inserted posting (a full scan of ledger_postings until now).
CREATE INDEX "ledger_postings_transaction_id_idx" ON "ledger_postings" ("transaction_id");
CREATE INDEX "ledger_postings_account_id_created_at_idx" ON "ledger_postings" ("account_id", "created_at", "id");
CREATE INDEX "ledger_transactions_transaction_date_idx" ON "ledger_transactions" ("transaction_date" DESC, "id" DESC);
CREATE INDEX "ledger_transactions_source_idx" ON "ledger_transactions" ("source_type", "source_id");
