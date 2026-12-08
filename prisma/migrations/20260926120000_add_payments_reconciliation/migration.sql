-- Slice 3, 6.7 "Airwallex inbound" — see CLAUDE.md's payments-webhook entry for the full design
-- writeup.
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history.
--
-- Purely additive, zero backfill concern: payment_transactions and reconciliations both have 0
-- rows in dev today (confirmed via a direct count before writing this migration — nothing has
-- ever posted an inbound deposit before this task), so the new NOT NULL/unique columns need no
-- data migration.

-- 1. Schema gap flagged by this task's own sandbox run: LedgerSourceType had no way to
--    attribute a "money held in suspense, no investment identified yet" posting to anything
--    other than an investment. Must be its own statement, not combined with anything that USES
--    the new value in the same migration file (Postgres restriction on ALTER TYPE ... ADD
--    VALUE), same as every other enum-widening precedent in this project's history.
ALTER TYPE "LedgerSourceType" ADD VALUE 'reconciliation';

-- 2. The 6 unmatched cases the task asks for, plus a defensive 7th (currency_mismatch) — see
--    the schema.prisma doc comment on this enum.
CREATE TYPE "ReconciliationUnmatchedReason" AS ENUM (
  'no_reference',
  'reference_not_ours',
  'unknown_reference',
  'currency_mismatch',
  'amount_far_off',
  'investment_wrong_status',
  'investment_already_funded'
);

-- 3. payment_transactions: payer name (not previously stored), and the partial unique index
--    that makes "the same deposit is processed exactly once, however many events or retries
--    arrive" a DATABASE-level guarantee, not an application check. Scoped to direction='inbound'
--    (an outbound payment's own airwallex_ref — e.g. a future refund's transfer id — is a
--    completely different id space and must never collide with this constraint) and
--    airwallex_ref IS NOT NULL (a payment_transactions row created some other way, with no
--    Airwallex reference at all, isn't part of this uniqueness concern).
ALTER TABLE "payment_transactions"
  ADD COLUMN "payer_name" TEXT;

CREATE UNIQUE INDEX "payment_transactions_airwallex_ref_inbound_key"
  ON "payment_transactions"("airwallex_ref")
  WHERE "direction" = 'inbound' AND "airwallex_ref" IS NOT NULL;

-- 4. reconciliations: which investment this is tied to (the automatically-identified candidate,
--    or an admin's manual match), why it needed admin attention (kept even once resolved — an
--    honest history, not erased), and who resolved it manually (no hard FK to users, same
--    convention as approval_requests.maker/checker).
ALTER TABLE "reconciliations"
  ADD COLUMN "investment_id" UUID,
  ADD COLUMN "unmatched_reason" "ReconciliationUnmatchedReason",
  ADD COLUMN "resolved_by" UUID;

ALTER TABLE "reconciliations"
  ADD CONSTRAINT "reconciliations_investment_id_fkey"
  FOREIGN KEY ("investment_id") REFERENCES "investments"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "reconciliations_investment_id_idx" ON "reconciliations"("investment_id");
CREATE INDEX "reconciliations_status_idx" ON "reconciliations"("status");

-- 5. airwallex_webhook_events — a raw, durable log of every webhook delivery this app accepted
--    (valid signature, within the timestamp tolerance), including ones that were ignored, so
--    nothing is invisible. event_id is unique so a literal redelivery of the SAME event is a
--    fast no-op — see the schema.prisma doc comment for why this is a convenience fast-path,
--    not the real per-deposit safety net (that's #3 above).
CREATE TABLE "airwallex_webhook_events" (
  "id" UUID NOT NULL,
  "event_id" TEXT NOT NULL,
  "event_name" TEXT NOT NULL,
  "deposit_id" TEXT,
  "signature_valid" BOOLEAN NOT NULL,
  "payload" JSONB NOT NULL,
  "payment_transaction_id" UUID,
  "outcome" TEXT NOT NULL DEFAULT 'received',
  "received_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "airwallex_webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "airwallex_webhook_events_event_id_key" ON "airwallex_webhook_events"("event_id");
CREATE INDEX "airwallex_webhook_events_deposit_id_idx" ON "airwallex_webhook_events"("deposit_id");

ALTER TABLE "airwallex_webhook_events"
  ADD CONSTRAINT "airwallex_webhook_events_payment_transaction_id_fkey"
  FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
