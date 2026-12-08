-- Field encryption at rest: each sensitive column gets a *_enc twin that holds only ciphertext (bx1.<keyId>.<payload>, see
-- src/security/crypto.ts); a CHECK refuses anything else. The plaintext columns stay, nullable, until a later migration drops them.
ALTER TABLE "users" ADD COLUMN "two_factor_secret_enc" TEXT;
ALTER TABLE "investor_profiles" ADD COLUMN "identity_document_number_enc" TEXT, ADD COLUMN "tax_id_enc" TEXT;
ALTER TABLE "kyc_profiles" ADD COLUMN "tax_id_enc" TEXT;
ALTER TABLE "company_kyc" ADD COLUMN "tax_id_enc" TEXT, ADD COLUMN "bank_details_enc" JSONB;
ALTER TABLE "investing_accounts" ADD COLUMN "bank_details_enc" JSONB NOT NULL DEFAULT '{}', ALTER COLUMN "bank_details" DROP NOT NULL;
ALTER TABLE "investing_account_pending_changes" ADD COLUMN "proposed_enc" JSONB NOT NULL DEFAULT '{}', ALTER COLUMN "proposed" DROP NOT NULL;
ALTER TABLE "payment_transactions" ADD COLUMN "destination_enc" JSONB;
ALTER TABLE "refunds" ADD COLUMN "destination_enc" JSONB NOT NULL DEFAULT '{}', ALTER COLUMN "destination" DROP NOT NULL;
ALTER TABLE "investments" ADD COLUMN "agreement_party_snapshot_enc" JSONB;

ALTER TABLE "users" ADD CONSTRAINT "users_two_factor_secret_enc_chk" CHECK ("two_factor_secret_enc" IS NULL OR "two_factor_secret_enc" LIKE 'bx1.%');
ALTER TABLE "investor_profiles" ADD CONSTRAINT "investor_profiles_encrypted_chk" CHECK (("identity_document_number_enc" IS NULL OR "identity_document_number_enc" LIKE 'bx1.%') AND ("tax_id_enc" IS NULL OR "tax_id_enc" LIKE 'bx1.%'));
ALTER TABLE "kyc_profiles" ADD CONSTRAINT "kyc_profiles_tax_id_enc_chk" CHECK ("tax_id_enc" IS NULL OR "tax_id_enc" LIKE 'bx1.%');
ALTER TABLE "company_kyc" ADD CONSTRAINT "company_kyc_encrypted_chk" CHECK (("tax_id_enc" IS NULL OR "tax_id_enc" LIKE 'bx1.%') AND ("bank_details_enc" IS NULL OR (jsonb_typeof("bank_details_enc") = 'string' AND ("bank_details_enc" #>> '{}') LIKE 'bx1.%')));
ALTER TABLE "investing_accounts" ADD CONSTRAINT "investing_accounts_bank_details_enc_chk" CHECK ("bank_details_enc" = '{}'::jsonb OR (jsonb_typeof("bank_details_enc") = 'string' AND ("bank_details_enc" #>> '{}') LIKE 'bx1.%'));
ALTER TABLE "investing_account_pending_changes" ADD CONSTRAINT "investing_account_pending_changes_proposed_enc_chk" CHECK ("proposed_enc" = '{}'::jsonb OR (jsonb_typeof("proposed_enc") = 'string' AND ("proposed_enc" #>> '{}') LIKE 'bx1.%'));
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_destination_enc_chk" CHECK ("destination_enc" IS NULL OR (jsonb_typeof("destination_enc") = 'string' AND ("destination_enc" #>> '{}') LIKE 'bx1.%'));
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_destination_enc_chk" CHECK ("destination_enc" = '{}'::jsonb OR (jsonb_typeof("destination_enc") = 'string' AND ("destination_enc" #>> '{}') LIKE 'bx1.%'));
ALTER TABLE "investments" ADD CONSTRAINT "investments_agreement_party_snapshot_enc_chk" CHECK ("agreement_party_snapshot_enc" IS NULL OR (jsonb_typeof("agreement_party_snapshot_enc") = 'string' AND ("agreement_party_snapshot_enc" #>> '{}') LIKE 'bx1.%'));
