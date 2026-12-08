-- E-sign engine (Slice 3, 6.4) — see CLAUDE.md's e-sign entry for the full design.
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history.

-- New role for the investor's optional witness (signs on the same device immediately after
-- the investor). Not referenced anywhere else in this migration, so this is safe to run
-- inside Prisma's per-migration transaction on Postgres 12+ (same precedent as the
-- ScreeningSubjectType 'beneficial_owner' addition).
ALTER TYPE "EsignRoleKey" ADD VALUE 'witness';

-- How a field's value gets populated — auto (data-bound), signer_entered, or signature.
CREATE TYPE "EsignFieldFillMode" AS ENUM ('auto', 'signer_entered', 'signature');

-- How a captured signature was produced.
CREATE TYPE "SignatureInputMethod" AS ENUM ('drawn', 'typed');

-- esign_templates: version metadata + a uniqueness guarantee per (name, version).
ALTER TABLE "esign_templates" ADD COLUMN "uploaded_by" UUID;
ALTER TABLE "esign_templates" ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE UNIQUE INDEX "esign_templates_name_version_key" ON "esign_templates"("name", "version");

-- esign_fields: the field-definition columns the engine needs — label (display), fillMode +
-- dataBinding (the config-driven merge mechanism), createdAt. Table is new/unused, so no
-- backfill concern, but fillMode still needs a value for any pre-existing row: default to
-- 'signer_entered' (the safest fallback — never silently auto-fills or treats an existing row
-- as a signature slot) then drop the default so every future INSERT must specify it explicitly.
ALTER TABLE "esign_fields" ADD COLUMN "label" TEXT;
ALTER TABLE "esign_fields" ADD COLUMN "fill_mode" "EsignFieldFillMode" NOT NULL DEFAULT 'signer_entered';
ALTER TABLE "esign_fields" ALTER COLUMN "fill_mode" DROP DEFAULT;
ALTER TABLE "esign_fields" ADD COLUMN "data_binding" TEXT;
ALTER TABLE "esign_fields" ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- esign_recipients: audit-trail additions (who signed, as typed at signing time; their user
-- agent; the hash of the exact document they signed — see CLAUDE.md's audit-trail guarantee).
ALTER TABLE "esign_recipients" ADD COLUMN "display_name" TEXT;
ALTER TABLE "esign_recipients" ADD COLUMN "user_agent" TEXT;
ALTER TABLE "esign_recipients" ADD COLUMN "document_hash" TEXT;

-- esign_envelopes: at most one PENDING and at most one COMPLETED envelope per investment.
-- Partial/filtered unique indexes have no Prisma schema DSL representation (as of Prisma 7),
-- so these exist only here — schema.prisma carries a comment pointing here. This is the DB-
-- level guarantee behind "signing an already-signed investment is refused": the completed
-- index makes a second completed envelope for the same investment impossible outright.
CREATE UNIQUE INDEX "esign_envelopes_one_pending_per_investment"
ON "esign_envelopes" ("investment_id")
WHERE "status" = 'pending';

CREATE UNIQUE INDEX "esign_envelopes_one_completed_per_investment"
ON "esign_envelopes" ("investment_id")
WHERE "status" = 'completed';

-- user_signatures: widen for witness support (no user account, so userId must be nullable —
-- the FK constraint is dropped and re-added without NOT NULL) and add method/typedText, the
-- input-method + raw-typed-text columns behind a typed signature's vector-text PDF stamp.
-- Table was entirely unused before this build (confirmed via grep — no app code referenced
-- it), so widening it is zero-risk to any existing data.
ALTER TABLE "user_signatures" DROP CONSTRAINT "user_signatures_user_id_fkey";
ALTER TABLE "user_signatures" ALTER COLUMN "user_id" DROP NOT NULL;
ALTER TABLE "user_signatures" ADD CONSTRAINT "user_signatures_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "user_signatures" ADD COLUMN "method" "SignatureInputMethod" NOT NULL DEFAULT 'typed';
ALTER TABLE "user_signatures" ALTER COLUMN "method" DROP DEFAULT;
ALTER TABLE "user_signatures" ADD COLUMN "typed_text" TEXT;

-- documents: scope an admin's optional countersignature-scan upload (type=agreement) to the
-- specific investment it belongs to (Slice 3, 6.4 item 5) — one investor can have several
-- investments/agreements, so userId alone isn't enough to disambiguate. Table was entirely
-- unused before this (confirmed via grep), so this is zero-risk to any existing data.
ALTER TABLE "documents" ADD COLUMN "investment_id" UUID;
ALTER TABLE "documents" ADD COLUMN "uploaded_by" UUID;
ALTER TABLE "documents" ADD CONSTRAINT "documents_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
