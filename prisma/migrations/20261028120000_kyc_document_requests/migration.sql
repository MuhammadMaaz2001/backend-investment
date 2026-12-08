-- Document requests: compliance asks an investor whose KYC case is APPROVED for a new document (an expiring passport, a company
-- certificate). The case stays approved. open -> submitted (the investor uploaded one) -> fulfilled (compliance verified it; the document
-- it replaces is superseded in the same transaction). A rejected upload sends the request back to open. open/submitted -> cancelled.

CREATE TYPE "KycDocumentRequestStatus" AS ENUM ('open', 'submitted', 'fulfilled', 'cancelled');

CREATE TABLE "kyc_document_requests" (
  "id"                    UUID                       NOT NULL,
  "kyc_profile_id"        UUID                       NOT NULL,
  "owner_type"            "KycDocOwnerType"          NOT NULL,
  "owner_id"              UUID,
  "category"              "KycDocCategory"           NOT NULL,
  "replaces_document_id"  UUID,
  "reason"                TEXT                       NOT NULL,
  "status"                "KycDocumentRequestStatus" NOT NULL DEFAULT 'open',
  "rejection_reason"      TEXT,
  "submitted_document_id" UUID,
  "requested_by"          UUID                       NOT NULL,
  "cancelled_by"          UUID,
  "cancel_note"           TEXT,
  "created_at"            TIMESTAMP(3)               NOT NULL,
  "submitted_at"          TIMESTAMP(3),
  "fulfilled_at"          TIMESTAMP(3),
  "cancelled_at"          TIMESTAMP(3),
  CONSTRAINT "kyc_document_requests_pkey" PRIMARY KEY ("id"),
  -- Whose document: the investor (stored as applicant, no owner id), a director, a company's UBO (ubo), a beneficial owner of an
  -- individual (beneficial_owner; both read as "ubo" in the API), or the company (its company_kyc id). The same owner type and id
  -- the person's documents use, so an upload matches its request.
  CONSTRAINT "kyc_document_requests_owner_check" CHECK (
    "owner_type" IN ('applicant', 'director', 'ubo', 'beneficial_owner', 'company')
    AND ("owner_type" = 'applicant') = ("owner_id" IS NULL)
  ),
  CONSTRAINT "kyc_document_requests_reason_check" CHECK (length(btrim("reason")) > 0),
  CONSTRAINT "kyc_document_requests_state_check" CHECK (
    CASE "status"
      WHEN 'open'      THEN "submitted_document_id" IS NULL AND "submitted_at" IS NULL AND "fulfilled_at" IS NULL AND "cancelled_at" IS NULL AND "cancelled_by" IS NULL
      WHEN 'submitted' THEN "submitted_document_id" IS NOT NULL AND "submitted_at" IS NOT NULL AND "fulfilled_at" IS NULL AND "cancelled_at" IS NULL AND "cancelled_by" IS NULL
      WHEN 'fulfilled' THEN "submitted_document_id" IS NOT NULL AND "submitted_at" IS NOT NULL AND "fulfilled_at" IS NOT NULL AND "cancelled_at" IS NULL AND "cancelled_by" IS NULL
      WHEN 'cancelled' THEN "cancelled_at" IS NOT NULL AND "cancelled_by" IS NOT NULL AND "fulfilled_at" IS NULL
    END
  )
);
CREATE INDEX "kyc_document_requests_case_idx" ON "kyc_document_requests" ("kyc_profile_id", "created_at" DESC);
-- One live request per document being replaced; one uploaded document answers at most one request.
CREATE UNIQUE INDEX "kyc_document_requests_one_live_per_document_key" ON "kyc_document_requests" ("replaces_document_id")
  WHERE "replaces_document_id" IS NOT NULL AND "status" IN ('open', 'submitted');
CREATE UNIQUE INDEX "kyc_document_requests_submitted_document_id_key" ON "kyc_document_requests" ("submitted_document_id");

ALTER TABLE "kyc_document_requests" ADD CONSTRAINT "kyc_document_requests_kyc_profile_id_fkey"
  FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kyc_document_requests" ADD CONSTRAINT "kyc_document_requests_replaces_document_id_fkey"
  FOREIGN KEY ("replaces_document_id") REFERENCES "kyc_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kyc_document_requests" ADD CONSTRAINT "kyc_document_requests_submitted_document_id_fkey"
  FOREIGN KEY ("submitted_document_id") REFERENCES "kyc_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kyc_document_requests" ADD CONSTRAINT "kyc_document_requests_requested_by_fkey"
  FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kyc_document_requests" ADD CONSTRAINT "kyc_document_requests_cancelled_by_fkey"
  FOREIGN KEY ("cancelled_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A fulfilled or cancelled request is final. A live one never changes its case, owner, category, replaced document, reason or requester.
CREATE FUNCTION "refuse_kyc_document_request_change"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" IN ('fulfilled', 'cancelled') THEN
    RAISE EXCEPTION 'A fulfilled or cancelled document request cannot be changed';
  END IF;
  IF (NEW."kyc_profile_id", NEW."owner_type", NEW."owner_id", NEW."category", NEW."replaces_document_id", NEW."reason", NEW."requested_by", NEW."created_at")
     IS DISTINCT FROM (OLD."kyc_profile_id", OLD."owner_type", OLD."owner_id", OLD."category", OLD."replaces_document_id", OLD."reason", OLD."requested_by", OLD."created_at") THEN
    RAISE EXCEPTION 'A document request''s subject cannot be changed';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "kyc_document_requests_freeze" BEFORE UPDATE ON "kyc_document_requests"
  FOR EACH ROW EXECUTE FUNCTION "refuse_kyc_document_request_change"();

-- The newer document that replaced this one (set when a request is fulfilled). Set once, never changed or cleared.
ALTER TABLE "kyc_documents" ADD COLUMN "superseded_by_id" UUID;
ALTER TABLE "kyc_documents" ADD CONSTRAINT "kyc_documents_superseded_by_id_check" CHECK ("superseded_by_id" <> "id");
ALTER TABLE "kyc_documents" ADD CONSTRAINT "kyc_documents_superseded_by_id_fkey"
  FOREIGN KEY ("superseded_by_id") REFERENCES "kyc_documents"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

CREATE FUNCTION "refuse_kyc_document_supersede_change"() RETURNS trigger AS $$
BEGIN
  IF OLD."superseded_by_id" IS NOT NULL AND NEW."superseded_by_id" IS DISTINCT FROM OLD."superseded_by_id" THEN
    RAISE EXCEPTION 'A superseded document stays superseded';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "kyc_documents_superseded_once" BEFORE UPDATE OF "superseded_by_id" ON "kyc_documents"
  FOR EACH ROW EXECUTE FUNCTION "refuse_kyc_document_supersede_change"();
