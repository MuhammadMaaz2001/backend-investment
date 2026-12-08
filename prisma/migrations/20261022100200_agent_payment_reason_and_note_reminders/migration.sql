-- What an agent is told when a person holds their commission payment: a pick from the same fixed list investors get (InvestorHoldReason),
-- never the admin's note. Set only on a payment an administrator holds, and cleared with the hold.
ALTER TABLE "commission_payments" ADD COLUMN "held_agent_reason" "InvestorHoldReason";
ALTER TABLE "commission_payments" ADD CONSTRAINT "commission_payments_agent_reason_chk"
  CHECK ("held_agent_reason" IS NULL OR ("status" = 'held' AND "held_reason" = 'admin_hold'));

-- The day a note's reminder was last raised, so the daily job raises it at most once per note per date (a reminder moved to a new day is raised again on that day).
ALTER TABLE "agent_notes" ADD COLUMN "reminded_on" DATE;
CREATE INDEX "agent_notes_reminder_due_idx" ON "agent_notes" ("remind_on") WHERE "done_at" IS NULL AND "remind_on" IS NOT NULL;
