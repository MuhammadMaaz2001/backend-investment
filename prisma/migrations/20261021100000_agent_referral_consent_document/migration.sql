-- The consent document for a change of agent (agent_referral:relink).
--
-- An administrator who raises a link or re-link records the investor's consent (method, date, note). This adds the optional document that
-- proves it: a PDF, JPEG or PNG the administrator uploads. The file lives in object storage under the administrator's own folder
-- (agent-referral-consent/<administrator id>/...); the row keeps only its key and what was found when the stored file was read back
-- (name to show, real content type, size). It is set when the request is raised and never changes afterwards, and one file belongs to
-- at most one link. A link made by a referral code at sign-up has no administrator and no document.

ALTER TABLE "agent_referral_links"
  ADD COLUMN "consent_document_key"  TEXT,
  ADD COLUMN "consent_document_name" TEXT,
  ADD COLUMN "consent_document_type" TEXT,
  ADD COLUMN "consent_document_size" INTEGER;

-- All four are set together or none is; a document has a real type and a real size; it sits in the folder this feature mints; and a
-- sign-up (referral code) link never carries one.
ALTER TABLE "agent_referral_links" ADD CONSTRAINT "agent_referral_links_consent_document_chk" CHECK (
  (
    "consent_document_key" IS NULL
    AND "consent_document_name" IS NULL
    AND "consent_document_type" IS NULL
    AND "consent_document_size" IS NULL
  )
  OR (
    "consent_document_key" LIKE 'agent-referral-consent/%'
    AND "consent_document_name" IS NOT NULL AND length("consent_document_name") BETWEEN 1 AND 255
    AND "consent_document_type" IN ('application/pdf', 'image/jpeg', 'image/png')
    AND "consent_document_size" IS NOT NULL AND "consent_document_size" > 0
    AND "source" <> 'referral_code'
  )
);

-- One stored file can be the consent of only one link (a refused upload is deleted, so a file already attached must never be reused).
CREATE UNIQUE INDEX "agent_referral_links_consent_document_key" ON "agent_referral_links" ("consent_document_key") WHERE "consent_document_key" IS NOT NULL;

-- The consent record is evidence of what was agreed when the request was raised: refuse any later change to it.
CREATE FUNCTION "refuse_agent_referral_consent_document_change"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'The consent document of a change of agent cannot be changed once it is recorded';
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "agent_referral_links_consent_document_frozen" BEFORE UPDATE ON "agent_referral_links"
  FOR EACH ROW
  WHEN (
    OLD."consent_document_key"  IS DISTINCT FROM NEW."consent_document_key"
    OR OLD."consent_document_name" IS DISTINCT FROM NEW."consent_document_name"
    OR OLD."consent_document_type" IS DISTINCT FROM NEW."consent_document_type"
    OR OLD."consent_document_size" IS DISTINCT FROM NEW."consent_document_size"
  )
  EXECUTE FUNCTION "refuse_agent_referral_consent_document_change"();
