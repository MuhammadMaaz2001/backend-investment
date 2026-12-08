-- Approvals: a request the super admin raised and executed in one step is flagged, and a withdrawn
-- request records who withdrew it and why.
ALTER TABLE "approval_requests"
  ADD COLUMN "direct_by_super_admin" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "withdrawn_by" UUID,
  ADD COLUMN "withdrawal_reason" TEXT;

-- What the payer typed in the transfer's reference field, kept as its own column so the admin
-- screens can show it next to Airwallex's deposit id. Backfilled from the raw webhook log: for each
-- deposit, the first logged event that carried a non-empty reference.
ALTER TABLE "payment_transactions" ADD COLUMN "payer_reference" TEXT;

UPDATE "payment_transactions" AS p
SET "payer_reference" = src.ref
FROM (
  SELECT DISTINCT ON (e."deposit_id") e."deposit_id" AS deposit_id, BTRIM(e."payload" -> 'data' ->> 'reference') AS ref
  FROM "airwallex_webhook_events" e
  WHERE e."event_name" IN ('deposit.settled', 'balance.ga.top_up')
    AND e."deposit_id" IS NOT NULL
    AND NULLIF(BTRIM(e."payload" -> 'data' ->> 'reference'), '') IS NOT NULL
  ORDER BY e."deposit_id", e."received_at"
) AS src
WHERE p."airwallex_ref" = src.deposit_id
  AND p."direction" = 'inbound'
  AND p."payer_reference" IS NULL;
