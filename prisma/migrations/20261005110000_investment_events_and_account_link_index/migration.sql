-- investment_events: one row for every change of an investment's status, written in the same
-- transaction as the change (investments/events.ts is the only writer). Like kyc_events, but for
-- the investment journey: who did it, from what to what, and a small metadata object.

-- CreateEnum
CREATE TYPE "InvestmentEventType" AS ENUM (
  'created', 'agreement_signed', 'funding_instructions_shown', 'funds_received', 'funding_shortfall',
  'awaiting_approval', 'activated', 'deposit_taken_back', 'deposit_reversed', 'cancelled_by_refund',
  'refund_cancelled', 'backfilled'
);

-- CreateEnum
CREATE TYPE "InvestmentEventActorKind" AS ENUM ('investor', 'admin', 'system');

-- CreateTable
CREATE TABLE "investment_events" (
    "id" UUID NOT NULL,
    "investment_id" UUID NOT NULL,
    "type" "InvestmentEventType" NOT NULL,
    "from_status" "InvestmentStatus",
    "to_status" "InvestmentStatus" NOT NULL,
    -- No foreign key: the automated system actor has no users row.
    "actor_id" UUID,
    "actor_kind" "InvestmentEventActorKind" NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "backfilled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "investment_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "investment_events_investment_id_created_at_idx" ON "investment_events"("investment_id", "created_at");

-- AddForeignKey
ALTER TABLE "investment_events" ADD CONSTRAINT "investment_events_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One event per existing investment, marked backfilled, dated from the best timestamp that exists
-- for the status it is in (activation approval, the latest deposit received, the signing date),
-- else the day it was created. It states where each investment stood when events began; the
-- steps before that were never recorded and are not invented.
INSERT INTO "investment_events" ("id", "investment_id", "type", "from_status", "to_status", "actor_id", "actor_kind", "metadata", "backfilled", "created_at")
SELECT
  gen_random_uuid(), i.id, 'backfilled', NULL, i.status, NULL, 'system',
  '{"note":"Recorded when events were introduced, from the timestamps that already existed"}'::jsonb,
  true,
  COALESCE(
    CASE
      WHEN i.status IN ('active', 'matured', 'withdrawn') THEN
        (SELECT MAX(r.decided_at) FROM "approval_requests" r
          WHERE r.entity_type = 'investment' AND r.action = 'activate' AND r.entity_id = i.id AND r.status = 'approved')
      WHEN i.status IN ('funding_received', 'funding_shortfall', 'pending_approval', 'funding_reversed') THEN
        (SELECT MAX(p.completed_at) FROM "payment_transactions" p
          WHERE p.direction = 'inbound' AND p.settles_type = 'investment' AND p.settles_id = i.id)
    END,
    (SELECT e.completed_date FROM "esign_envelopes" e WHERE e.investment_id = i.id AND e.status = 'completed'),
    i.created_at
  )
FROM "investments" i;

-- investments.investing_account_id is now written (and read for payouts and refunds).
CREATE INDEX "investments_investing_account_id_idx" ON "investments"("investing_account_id");
