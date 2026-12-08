-- Package data room additions: FAQs, the operational updates feed, version history, internal notes and preview links.
--
-- Everything here lives in its own table. NOTHING is added to "packages": the investor package detail spreads that row, so a column there
-- would reach investors. Prisma has no syntax for the CHECKs and triggers below: they exist only in this file (schema.prisma points at it).

CREATE TYPE "PackageUpdateStatus" AS ENUM ('draft', 'published');
CREATE TYPE "PackageVersionTrigger" AS ENUM ('publish', 'content_save');

-- ---------- FAQs ----------
CREATE TABLE "package_faqs" (
  "id"            UUID          NOT NULL,
  "package_id"    UUID          NOT NULL,
  "question"      VARCHAR(300)  NOT NULL,
  "answer_html"   TEXT          NOT NULL,
  "display_order" INTEGER       NOT NULL DEFAULT 0,
  "created_at"    TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"    TIMESTAMP(3)  NOT NULL,
  CONSTRAINT "package_faqs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "package_faqs_package_order_idx" ON "package_faqs" ("package_id", "display_order");
ALTER TABLE "package_faqs" ADD CONSTRAINT "package_faqs_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_faqs" ADD CONSTRAINT "package_faqs_question_chk" CHECK (length(btrim("question")) >= 1);
ALTER TABLE "package_faqs" ADD CONSTRAINT "package_faqs_answer_chk" CHECK (length(btrim("answer_html")) >= 1);

-- ---------- Updates feed ----------
CREATE TABLE "package_updates" (
  "id"           UUID                  NOT NULL,
  "package_id"   UUID                  NOT NULL,
  "title"        VARCHAR(200)          NOT NULL,
  "body_html"    TEXT                  NOT NULL,
  "status"       "PackageUpdateStatus" NOT NULL DEFAULT 'draft',
  "published_at" TIMESTAMP(3),
  "created_by"   UUID                  NOT NULL,
  "created_at"   TIMESTAMP(3)          NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"   TIMESTAMP(3)          NOT NULL,
  CONSTRAINT "package_updates_pkey" PRIMARY KEY ("id")
);
-- The investor feed: published posts of one package, newest first.
CREATE INDEX "package_updates_feed_idx" ON "package_updates" ("package_id", "status", "published_at", "id");
ALTER TABLE "package_updates" ADD CONSTRAINT "package_updates_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_updates" ADD CONSTRAINT "package_updates_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_updates" ADD CONSTRAINT "package_updates_title_chk" CHECK (length(btrim("title")) >= 1);
-- A post is published if and only if it says when.
ALTER TABLE "package_updates" ADD CONSTRAINT "package_updates_published_chk" CHECK (("status" = 'published') = ("published_at" IS NOT NULL));

-- Once published, a post stays published: it cannot go back to a draft, move to another package, change when it was published or be deleted.
-- (Its title, body and images can still be edited.)
CREATE FUNCTION "refuse_published_package_update_change"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'published' THEN
      RAISE EXCEPTION 'A published update cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD."status" = 'published' AND (
    NEW."status" <> 'published'
    OR NEW."published_at" IS DISTINCT FROM OLD."published_at"
    OR NEW."package_id" IS DISTINCT FROM OLD."package_id"
    OR NEW."created_by" IS DISTINCT FROM OLD."created_by"
  ) THEN
    RAISE EXCEPTION 'A published update cannot be unpublished or moved';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "package_updates_published_frozen" BEFORE UPDATE OR DELETE ON "package_updates"
  FOR EACH ROW EXECUTE FUNCTION "refuse_published_package_update_change"();

CREATE TABLE "package_update_images" (
  "id"            UUID          NOT NULL,
  "update_id"     UUID          NOT NULL,
  "object_key"    TEXT          NOT NULL,
  "file_name"     VARCHAR(255),
  "alt_text"      VARCHAR(300),
  "display_order" INTEGER       NOT NULL DEFAULT 0,
  "created_at"    TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "package_update_images_pkey" PRIMARY KEY ("id")
);
-- One stored file belongs to one post only (a refused upload is deleted, so a file already attached must never be reused).
CREATE UNIQUE INDEX "package_update_images_object_key_key" ON "package_update_images" ("object_key");
CREATE INDEX "package_update_images_order_idx" ON "package_update_images" ("update_id", "display_order");
ALTER TABLE "package_update_images" ADD CONSTRAINT "package_update_images_update_id_fkey"
  FOREIGN KEY ("update_id") REFERENCES "package_updates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "package_update_images" ADD CONSTRAINT "package_update_images_key_chk" CHECK ("object_key" LIKE 'packages/%/update_image/%');

-- ---------- Version history ----------
CREATE TABLE "package_versions" (
  "id"             UUID                    NOT NULL,
  "package_id"     UUID                    NOT NULL,
  "version_number" INTEGER                 NOT NULL,
  "created_at"     TIMESTAMP(3)            NOT NULL,
  "created_by"     UUID,
  "trigger"        "PackageVersionTrigger" NOT NULL,
  "snapshot"       JSONB                   NOT NULL,
  "changes"        JSONB                   NOT NULL,
  "content_hash"   TEXT                    NOT NULL,
  CONSTRAINT "package_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "package_versions_package_number_key" ON "package_versions" ("package_id", "version_number");
ALTER TABLE "package_versions" ADD CONSTRAINT "package_versions_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_versions" ADD CONSTRAINT "package_versions_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_versions" ADD CONSTRAINT "package_versions_number_chk" CHECK ("version_number" >= 1);
ALTER TABLE "package_versions" ADD CONSTRAINT "package_versions_hash_chk" CHECK ("content_hash" ~ '^[0-9a-f]{64}$');

-- ---------- Internal notes ----------
CREATE TABLE "package_internal_notes" (
  "id"         UUID         NOT NULL,
  "package_id" UUID         NOT NULL,
  "author_id"  UUID         NOT NULL,
  "body"       TEXT         NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "package_internal_notes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "package_internal_notes_package_idx" ON "package_internal_notes" ("package_id", "created_at");
ALTER TABLE "package_internal_notes" ADD CONSTRAINT "package_internal_notes_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_internal_notes" ADD CONSTRAINT "package_internal_notes_author_id_fkey"
  FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_internal_notes" ADD CONSTRAINT "package_internal_notes_body_chk" CHECK (length(btrim("body")) >= 1);

-- ---------- Preview links ----------
-- Only the SHA-256 of the token is stored. A link stops working at "expires_at", or as soon as "revoked_at" is set (done when the package is published).
CREATE TABLE "package_preview_links" (
  "id"         UUID         NOT NULL,
  "package_id" UUID         NOT NULL,
  "token_hash" TEXT         NOT NULL,
  "created_by" UUID         NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "revoked_at" TIMESTAMP(3),
  CONSTRAINT "package_preview_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "package_preview_links_token_hash_key" ON "package_preview_links" ("token_hash");
CREATE INDEX "package_preview_links_package_idx" ON "package_preview_links" ("package_id");
ALTER TABLE "package_preview_links" ADD CONSTRAINT "package_preview_links_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_preview_links" ADD CONSTRAINT "package_preview_links_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "package_preview_links" ADD CONSTRAINT "package_preview_links_expiry_chk" CHECK ("expires_at" > "created_at");

-- ---------- Append-only: versions and notes are never changed or deleted ----------
CREATE FUNCTION "refuse_package_record_change"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'A package version or internal note cannot be changed or deleted';
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "package_versions_append_only" BEFORE UPDATE OR DELETE ON "package_versions"
  FOR EACH ROW EXECUTE FUNCTION "refuse_package_record_change"();
CREATE TRIGGER "package_internal_notes_append_only" BEFORE UPDATE OR DELETE ON "package_internal_notes"
  FOR EACH ROW EXECUTE FUNCTION "refuse_package_record_change"();
