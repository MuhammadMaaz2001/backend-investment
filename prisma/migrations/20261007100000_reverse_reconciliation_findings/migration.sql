-- What the daily comparison with Airwallex (payments/reverseReconciliation.ts) found that disagrees
-- with our own records, kept so the admin screen can show it without calling Airwallex on every read.
-- One row per (kind, airwallex_id): a later run refreshes last_seen_at instead of adding another, and
-- resolved_at is set once a run no longer sees the disagreement. The row's own id is what
-- stuck_record_alerts keys its once-only admin email on, so that table needs no change.
CREATE TABLE "reverse_reconciliation_findings" (
  "id"                     UUID          NOT NULL,
  "kind"                   TEXT          NOT NULL,
  "airwallex_id"           TEXT          NOT NULL,
  "payment_transaction_id" UUID,
  "our_status"             TEXT,
  "airwallex_status"       TEXT,
  "our_amount"             DECIMAL(18,2),
  "airwallex_amount"       DECIMAL(18,2),
  "currency"               TEXT,
  "detail"                 JSONB,
  "first_found_at"         TIMESTAMP(3)  NOT NULL,
  "last_seen_at"           TIMESTAMP(3)  NOT NULL,
  "resolved_at"            TIMESTAMP(3),

  CONSTRAINT "reverse_reconciliation_findings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "reverse_reconciliation_findings_kind_airwallex_id_key" ON "reverse_reconciliation_findings"("kind", "airwallex_id");
CREATE INDEX "reverse_reconciliation_findings_resolved_at_idx" ON "reverse_reconciliation_findings"("resolved_at");

ALTER TABLE "reverse_reconciliation_findings"
  ADD CONSTRAINT "reverse_reconciliation_findings_payment_transaction_id_fkey"
  FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
