-- The three generated investor documents live in "statements", like the payout advice and the maturity statement: a random object
-- key, the SHA-256 of the stored bytes, and never changed once written (the existing statements_no_update trigger covers them).
-- Each one names its investment and covers a period (statements_period_chk already requires both dates, in order):
--   investment_certificate   start date to the signed maturity date; one per investment
--   withdrawal_confirmation  paid date to paid date; one per PAYMENT (a withdrawal the bank returned and that was sent again is a
--                            new payment, so it gets a new confirmation); names its withdrawal and that payment
--   signing_certificate      signed day to signed day; one per signed envelope
-- Prisma has no syntax for the partial unique index or the CHECK below; they exist only here (schema.prisma points at this file).

ALTER TABLE "statements"
  ADD COLUMN "withdrawal_id"          UUID,
  ADD COLUMN "payment_transaction_id" UUID,
  ADD COLUMN "envelope_id"            UUID;

ALTER TABLE "statements" ADD CONSTRAINT "statements_withdrawal_fkey"
  FOREIGN KEY ("withdrawal_id") REFERENCES "withdrawals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statements" ADD CONSTRAINT "statements_payment_transaction_fkey"
  FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statements" ADD CONSTRAINT "statements_envelope_fkey"
  FOREIGN KEY ("envelope_id") REFERENCES "esign_envelopes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A payment is confirmed at most once, and an envelope has at most one signing certificate, whoever generates them and however often.
CREATE UNIQUE INDEX "statements_payment_transaction_id_key" ON "statements"("payment_transaction_id");
CREATE UNIQUE INDEX "statements_envelope_id_key" ON "statements"("envelope_id");
CREATE INDEX "statements_withdrawal_id_idx" ON "statements"("withdrawal_id");
-- One investment confirmation per investment.
CREATE UNIQUE INDEX "statements_one_certificate_per_investment" ON "statements"("investment_id") WHERE "kind" = 'investment_certificate';

-- A withdrawal confirmation names its withdrawal and payment and nothing else does; a signing certificate names its envelope and
-- nothing else does; all three name their investment.
ALTER TABLE "statements" ADD CONSTRAINT "statements_investor_document_chk" CHECK (
  (("kind" = 'withdrawal_confirmation') = ("withdrawal_id" IS NOT NULL))
  AND (("kind" = 'withdrawal_confirmation') = ("payment_transaction_id" IS NOT NULL))
  AND (("kind" = 'signing_certificate') = ("envelope_id" IS NOT NULL))
  AND ("kind" NOT IN ('investment_certificate', 'withdrawal_confirmation', 'signing_certificate') OR "investment_id" IS NOT NULL)
);
