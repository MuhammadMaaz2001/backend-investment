-- Captures whatever sender-side account detail Airwallex's deposit webhooks actually send,
-- beyond the payer name already stored on payer_name. Checked against this project's own
-- confirmed-live sandbox captures (src/payments/service.ts's module header, tests/helpers/
-- airwallex.ts's fixtures): deposit.settled carries only data.payer.name; balance.ga.top_up
-- additionally carries data.transaction_reference.payer_bank_name. Neither event carries an
-- account number, IBAN or bank country. Nullable, written once per deposit, never logged.
ALTER TABLE "payment_transactions" ADD COLUMN "payer_details" JSONB;
