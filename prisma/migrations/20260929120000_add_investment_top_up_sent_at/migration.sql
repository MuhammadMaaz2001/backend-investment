-- The investor's "I've sent the difference" declaration on a funding_shortfall investment.
-- Separate from payment_sent_at (their original "I've sent my payment", which stays as history)
-- so a top-up is new, notifiable information rather than a repeat click. Information only, like
-- payment_sent_at: nothing reads it to move money or change status. Set once, never cleared.
--
-- Written by hand — same non-interactive-environment reason as every other migration here.

ALTER TABLE "investments" ADD COLUMN "top_up_sent_at" TIMESTAMP(3);
