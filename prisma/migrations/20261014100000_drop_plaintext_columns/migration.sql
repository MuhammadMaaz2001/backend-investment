-- Field encryption, last step: the legacy plaintext columns are dropped. Every sensitive value now lives only in its *_enc column
-- (bx1.<keyId>.<payload>, see src/security/crypto.ts). The three "required" JSON columns lose their `{}` placeholder: the default goes
-- and the CHECK now accepts nothing but ciphertext.
ALTER TABLE "users" DROP COLUMN "two_factor_secret";
ALTER TABLE "investor_profiles" DROP COLUMN "identity_document_number", DROP COLUMN "tax_id";
ALTER TABLE "kyc_profiles" DROP COLUMN "tax_id";
ALTER TABLE "company_kyc" DROP COLUMN "tax_id", DROP COLUMN "bank_details";
ALTER TABLE "payment_transactions" DROP COLUMN "destination";
ALTER TABLE "investments" DROP COLUMN "agreement_party_snapshot";
ALTER TABLE "investing_accounts" DROP COLUMN "bank_details", ALTER COLUMN "bank_details_enc" DROP DEFAULT, DROP CONSTRAINT "investing_accounts_bank_details_enc_chk", ADD CONSTRAINT "investing_accounts_bank_details_enc_chk" CHECK (jsonb_typeof("bank_details_enc") = 'string' AND ("bank_details_enc" #>> '{}') LIKE 'bx1.%');
ALTER TABLE "investing_account_pending_changes" DROP COLUMN "proposed", ALTER COLUMN "proposed_enc" DROP DEFAULT, DROP CONSTRAINT "investing_account_pending_changes_proposed_enc_chk", ADD CONSTRAINT "investing_account_pending_changes_proposed_enc_chk" CHECK (jsonb_typeof("proposed_enc") = 'string' AND ("proposed_enc" #>> '{}') LIKE 'bx1.%');
ALTER TABLE "refunds" DROP COLUMN "destination", ALTER COLUMN "destination_enc" DROP DEFAULT, DROP CONSTRAINT "refunds_destination_enc_chk", ADD CONSTRAINT "refunds_destination_enc_chk" CHECK (jsonb_typeof("destination_enc") = 'string' AND ("destination_enc" #>> '{}') LIKE 'bx1.%');
