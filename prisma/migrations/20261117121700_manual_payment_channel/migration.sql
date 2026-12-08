-- Manual payment channel. Money in and out can go through Airwallex (channel 'airwallex', as before) or be paid or received by staff
-- outside the system (channel 'manual'). A manual payment is recorded by one admin and confirmed by another; its details live on the
-- payment row, its (bulk) records in two new tables.

-- 1. payment_transactions: the channel and the manual details.
ALTER TABLE "payment_transactions"
  ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'airwallex',
  ADD COLUMN "received_on" DATE,
  ADD COLUMN "paid_on" DATE,
  ADD COLUMN "receiving_account" TEXT,
  ADD COLUMN "sending_account" TEXT,
  ADD COLUMN "bank_reference" TEXT,
  ADD COLUMN "manual_note" TEXT,
  ADD COLUMN "manual_request_id" UUID,
  ADD COLUMN "manual_recorded_by" UUID,
  ADD COLUMN "airwallex_cleared_at" TIMESTAMP(3);

-- A manual row never carries an Airwallex id, and is never "submitted" (a manual payment is accepted and settled in one step).
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_channel_check" CHECK ("channel" IN ('airwallex', 'manual'));
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_no_airwallex_ref_check" CHECK ("channel" = 'airwallex' OR "airwallex_ref" IS NULL);
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_never_submitted_check" CHECK ("channel" = 'airwallex' OR "status" <> 'submitted');

-- The manual details exist only on a manual row. A direction only has its own side's fields (inbound: received_on and receiving_account;
-- outbound: paid_on and sending_account).
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_details_check" CHECK (
  "channel" = 'manual'
  OR ("received_on" IS NULL AND "paid_on" IS NULL AND "receiving_account" IS NULL AND "sending_account" IS NULL AND "bank_reference" IS NULL AND "manual_note" IS NULL AND "manual_request_id" IS NULL AND "manual_recorded_by" IS NULL)
);
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_direction_check" CHECK (
  ("direction" = 'outbound' OR ("paid_on" IS NULL AND "sending_account" IS NULL))
  AND ("direction" = 'inbound' OR ("received_on" IS NULL AND "receiving_account" IS NULL))
);
-- A manual deposit, and a manual outbound payment once completed, is fully described and names the request that recorded it.
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_inbound_complete_check" CHECK (
  "channel" = 'airwallex' OR "direction" <> 'inbound'
  OR ("received_on" IS NOT NULL AND "receiving_account" IS NOT NULL AND "manual_request_id" IS NOT NULL AND "manual_recorded_by" IS NOT NULL)
);
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_outbound_complete_check" CHECK (
  "channel" = 'airwallex' OR "direction" <> 'outbound' OR "status" <> 'completed'
  OR ("paid_on" IS NOT NULL AND "sending_account" IS NOT NULL AND "manual_request_id" IS NOT NULL AND "manual_recorded_by" IS NOT NULL)
);
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_text_check" CHECK (
  ("receiving_account" IS NULL OR (length(btrim("receiving_account")) BETWEEN 1 AND 200))
  AND ("sending_account" IS NULL OR (length(btrim("sending_account")) BETWEEN 1 AND 200))
  AND ("bank_reference" IS NULL OR length("bank_reference") <= 100)
  AND ("manual_note" IS NULL OR length("manual_note") <= 1000)
);
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_request_id_fkey"
  FOREIGN KEY ("manual_request_id") REFERENCES "approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_manual_recorded_by_fkey"
  FOREIGN KEY ("manual_recorded_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One manual deposit per approval request (a bulk outbound request legitimately covers several payments, so this is inbound only).
CREATE UNIQUE INDEX "payment_transactions_manual_inbound_request_key" ON "payment_transactions" ("manual_request_id")
  WHERE "channel" = 'manual' AND "direction" = 'inbound';
-- The manual queue: outbound payments on the manual channel, by status.
CREATE INDEX "payment_transactions_manual_outbound_idx" ON "payment_transactions" ("status", "created_at")
  WHERE "direction" = 'outbound' AND "channel" = 'manual';

-- 2. The default outbound rail. A missing row or a NULL means 'airwallex' (what happened before); only the super admin changes it.
ALTER TABLE "payout_settings" ADD COLUMN "default_outbound_rail" TEXT;
ALTER TABLE "payout_settings" ADD CONSTRAINT "payout_settings_default_outbound_rail_check" CHECK ("default_outbound_rail" IS NULL OR "default_outbound_rail" IN ('airwallex', 'manual'));

-- 3. Manual payment records: one approval request = one record. type 'paid' records outbound payments as paid by hand; type 'return' records
-- that the bank sent a manually paid payment back. Items carry each payment's own date, sending account, reference and fee. Refunds and
-- withdrawals hold one item per record; payouts and commission payments may hold several.
CREATE TABLE "manual_payment_records" (
  "id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "approval_request_id" UUID NOT NULL,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  "decided_at" TIMESTAMP(3),
  CONSTRAINT "manual_payment_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "manual_payment_records_kind_check" CHECK ("kind" IN ('refund', 'payout', 'withdrawal', 'commission')),
  CONSTRAINT "manual_payment_records_type_check" CHECK ("type" IN ('paid', 'return')),
  CONSTRAINT "manual_payment_records_status_check" CHECK ("status" IN ('pending', 'confirmed', 'rejected', 'withdrawn')),
  CONSTRAINT "manual_payment_records_decided_check" CHECK (("status" = 'pending') = ("decided_at" IS NULL))
);
CREATE UNIQUE INDEX "manual_payment_records_approval_request_id_key" ON "manual_payment_records" ("approval_request_id");
CREATE UNIQUE INDEX "manual_payment_records_id_kind_key" ON "manual_payment_records" ("id", "kind");
CREATE INDEX "manual_payment_records_pending_idx" ON "manual_payment_records" ("kind", "created_at") WHERE "status" = 'pending';
-- Deferred, because the record is written before the request that carries its id (the request's own id is assigned first).
ALTER TABLE "manual_payment_records" ADD CONSTRAINT "manual_payment_records_approval_request_id_fkey"
  FOREIGN KEY ("approval_request_id") REFERENCES "approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "manual_payment_records" ADD CONSTRAINT "manual_payment_records_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "manual_payment_record_items" (
  "id" UUID NOT NULL,
  "record_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "item_id" UUID NOT NULL,
  "payment_transaction_id" UUID NOT NULL,
  "paid_on" DATE NOT NULL,
  "sending_account" TEXT NOT NULL,
  "bank_reference" TEXT,
  "fee" NUMERIC(18,2) NOT NULL DEFAULT 0,
  "note" TEXT,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "manual_payment_record_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "manual_payment_record_items_sending_account_check" CHECK (length(btrim("sending_account")) BETWEEN 1 AND 200),
  CONSTRAINT "manual_payment_record_items_bank_reference_check" CHECK ("bank_reference" IS NULL OR length("bank_reference") <= 100),
  CONSTRAINT "manual_payment_record_items_note_check" CHECK ("note" IS NULL OR length("note") <= 1000),
  CONSTRAINT "manual_payment_record_items_fee_check" CHECK ("fee" >= 0)
);
-- The item's kind is its record's kind (a composite key), so a record never mixes kinds.
ALTER TABLE "manual_payment_record_items" ADD CONSTRAINT "manual_payment_record_items_record_fkey"
  FOREIGN KEY ("record_id", "kind") REFERENCES "manual_payment_records"("id", "kind") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "manual_payment_record_items" ADD CONSTRAINT "manual_payment_record_items_payment_transaction_id_fkey"
  FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "manual_payment_record_items_record_payment_key" ON "manual_payment_record_items" ("record_id", "payment_transaction_id");
-- One live record per payment: a payment cannot sit in two pending records at once. An item stops being live when its record is confirmed,
-- rejected or withdrawn.
CREATE UNIQUE INDEX "manual_payment_record_items_one_live_per_payment_key" ON "manual_payment_record_items" ("payment_transaction_id") WHERE "active";
-- Refunds and withdrawals: one item per record.
CREATE UNIQUE INDEX "manual_payment_record_items_single_item_key" ON "manual_payment_record_items" ("record_id") WHERE "kind" IN ('refund', 'withdrawal');
CREATE INDEX "manual_payment_record_items_item_idx" ON "manual_payment_record_items" ("kind", "item_id");

-- Records are history: never deleted; a record changes only its status (once decided it is final); an item changes only by ceasing to be
-- live, once.
CREATE FUNCTION "refuse_manual_payment_record_change"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A manual payment record cannot be deleted';
  END IF;
  IF OLD."status" <> 'pending' THEN
    RAISE EXCEPTION 'A decided manual payment record cannot be changed';
  END IF;
  IF (NEW."id", NEW."kind", NEW."type", NEW."approval_request_id", NEW."created_by", NEW."created_at")
     IS DISTINCT FROM (OLD."id", OLD."kind", OLD."type", OLD."approval_request_id", OLD."created_by", OLD."created_at") THEN
    RAISE EXCEPTION 'What a manual payment record says cannot be changed';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "manual_payment_records_guard" BEFORE UPDATE OR DELETE ON "manual_payment_records"
  FOR EACH ROW EXECUTE FUNCTION "refuse_manual_payment_record_change"();

CREATE FUNCTION "refuse_manual_payment_item_change"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A manual payment record item cannot be deleted';
  END IF;
  IF (NEW."id", NEW."record_id", NEW."kind", NEW."item_id", NEW."payment_transaction_id", NEW."paid_on", NEW."sending_account", NEW."bank_reference", NEW."fee", NEW."note", NEW."created_at")
     IS DISTINCT FROM (OLD."id", OLD."record_id", OLD."kind", OLD."item_id", OLD."payment_transaction_id", OLD."paid_on", OLD."sending_account", OLD."bank_reference", OLD."fee", OLD."note", OLD."created_at") THEN
    RAISE EXCEPTION 'What a manual payment record item says cannot be changed';
  END IF;
  IF OLD."active" = false AND NEW."active" = true THEN
    RAISE EXCEPTION 'A manual payment record item that is no longer live cannot be made live again';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "manual_payment_record_items_guard" BEFORE UPDATE OR DELETE ON "manual_payment_record_items"
  FOR EACH ROW EXECUTE FUNCTION "refuse_manual_payment_item_change"();

-- 4. The channel of a payment is changed only while nothing has gone to Airwallex: never once the payment is submitted or completed, never
-- with an Airwallex id, never while a send is claimed, never on a deposit, never while a manual record for it is live, and never back once a
-- manual record has been confirmed. A payment that has ever had a send attempt moves to manual only after the app has asked Airwallex and
-- found nothing live (airwallex_cleared_at). A manual row can never be claimed for sending. The details of a recorded manual payment never
-- change.
CREATE FUNCTION "refuse_payment_channel_change"() RETURNS trigger AS $$
BEGIN
  IF NEW."channel" IS DISTINCT FROM OLD."channel" THEN
    IF OLD."direction" <> 'outbound' THEN
      RAISE EXCEPTION 'The channel of a deposit cannot be changed';
    END IF;
    IF OLD."status" IN ('submitted', 'completed') OR OLD."airwallex_ref" IS NOT NULL OR OLD."manual_request_id" IS NOT NULL THEN
      RAISE EXCEPTION 'This payment can no longer change channel';
    END IF;
    IF OLD."send_claimed_at" IS NOT NULL THEN
      RAISE EXCEPTION 'This payment is being sent and cannot change channel now';
    END IF;
    IF EXISTS (SELECT 1 FROM "manual_payment_record_items" WHERE "payment_transaction_id" = OLD."id" AND "active") THEN
      RAISE EXCEPTION 'A manual payment record for this payment is waiting for a decision, so its channel cannot be changed';
    END IF;
    IF NEW."channel" = 'manual' AND OLD."send_attempts" > 0 AND NEW."airwallex_cleared_at" IS NULL THEN
      RAISE EXCEPTION 'A payment that was already attempted at Airwallex can only move to manual once Airwallex has been checked';
    END IF;
  END IF;
  IF NEW."channel" = 'manual' AND ((OLD."send_claimed_at" IS NULL AND NEW."send_claimed_at" IS NOT NULL) OR NEW."send_attempts" > OLD."send_attempts") THEN
    RAISE EXCEPTION 'A payment on the manual channel is never sent by the system';
  END IF;
  IF OLD."manual_request_id" IS NOT NULL AND (NEW."manual_request_id", NEW."received_on", NEW."paid_on", NEW."receiving_account", NEW."sending_account", NEW."bank_reference", NEW."manual_note", NEW."manual_recorded_by")
     IS DISTINCT FROM (OLD."manual_request_id", OLD."received_on", OLD."paid_on", OLD."receiving_account", OLD."sending_account", OLD."bank_reference", OLD."manual_note", OLD."manual_recorded_by") THEN
    RAISE EXCEPTION 'The details of a recorded manual payment cannot be changed';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "payment_transactions_channel_guard" BEFORE UPDATE ON "payment_transactions"
  FOR EACH ROW EXECUTE FUNCTION "refuse_payment_channel_change"();
