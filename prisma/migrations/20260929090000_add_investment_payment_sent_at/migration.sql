-- "I've sent my payment" — the investor's own declaration that they have transferred the
-- money from their bank. It is INFORMATION ONLY: nothing reads this column to move money, post
-- to the ledger or change the investment's status. The real confirmation of funds still comes
-- from the Airwallex webhook or an admin's manual match. Null = the investor hasn't said so.
-- Set once, never cleared or overwritten (a repeat declaration is a no-op that keeps the
-- original time).
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project.

ALTER TABLE "investments" ADD COLUMN "payment_sent_at" TIMESTAMP(3);
