-- KYC/KYB document expiry alerts: one row per document, threshold and expiry date, written in the same transaction as the notices it
-- caused. The unique index is what makes the daily job tell each document's threshold once, however often it runs. A corrected expiry
-- date is a new key, so it is told again. The rows go with their document (an investor may delete a document while their case is editable).

CREATE TYPE "KycDocumentExpiryThreshold" AS ENUM ('expiring_soon', 'expired');

CREATE TABLE "kyc_document_expiry_alerts" (
  "id"              UUID                         NOT NULL,
  "kyc_document_id" UUID                         NOT NULL,
  "threshold"       "KycDocumentExpiryThreshold" NOT NULL,
  "expiry_date"     DATE                         NOT NULL,
  "alerted_at"      TIMESTAMP(3)                 NOT NULL,
  CONSTRAINT "kyc_document_expiry_alerts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "kyc_document_expiry_alerts_once_key" ON "kyc_document_expiry_alerts" ("kyc_document_id", "threshold", "expiry_date");
ALTER TABLE "kyc_document_expiry_alerts" ADD CONSTRAINT "kyc_document_expiry_alerts_kyc_document_id_fkey"
  FOREIGN KEY ("kyc_document_id") REFERENCES "kyc_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
