-- Category projects: where an investor's money is working. A category gets a profile (description and cover image) any signed-in investor
-- reads on package pages; each category gets projects (the existing, never used "sites" table, reshaped) with photos and videos, and each
-- project an updates feed (draft -> published -> retracted). Projects and updates are read only by investors who hold the category.
-- Prisma has no syntax for the CHECKs, guard and trigger below: they exist only in this file (schema.prisma points at it).

-- ---------- Category profile ----------
ALTER TABLE "categories" ADD COLUMN "description_html" TEXT;
ALTER TABLE "categories" ADD COLUMN "cover_image_key" TEXT;
ALTER TABLE "categories" ADD CONSTRAINT "categories_cover_image_key_chk"
  CHECK ("cover_image_key" IS NULL OR "cover_image_key" LIKE 'categories/%/cover_image/%');

-- ---------- Projects (the "sites" table) ----------
-- No code has ever written "sites"; reshaping it assumes it is empty, so refuse rather than guess what a hand-made row meant.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "sites") THEN
    RAISE EXCEPTION 'The sites table has rows; move them by hand before reshaping it into projects';
  END IF;
END
$$;

CREATE TYPE "SiteStatus" AS ENUM ('planned', 'active', 'completed');
CREATE TYPE "SiteUpdateStatus" AS ENUM ('draft', 'published', 'retracted');

-- "location" could hold an exact address (a project shows a city and country only); "active" is replaced by "status" and "visible".
ALTER TABLE "sites" DROP COLUMN "location";
ALTER TABLE "sites" DROP COLUMN "active";
ALTER TABLE "sites" ADD COLUMN "description_html" TEXT         NOT NULL DEFAULT '';
ALTER TABLE "sites" ADD COLUMN "city"             VARCHAR(100) NOT NULL;
ALTER TABLE "sites" ADD COLUMN "country"          CHAR(2)      NOT NULL;
ALTER TABLE "sites" ADD COLUMN "status"           "SiteStatus" NOT NULL DEFAULT 'planned';
ALTER TABLE "sites" ADD COLUMN "start_date"       DATE;
ALTER TABLE "sites" ADD COLUMN "display_order"    INTEGER      NOT NULL DEFAULT 0;
ALTER TABLE "sites" ADD COLUMN "visible"          BOOLEAN      NOT NULL DEFAULT false;
ALTER TABLE "sites" ADD COLUMN "created_by"       UUID         NOT NULL;
ALTER TABLE "sites" ADD COLUMN "created_at"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "sites" ADD COLUMN "updated_at"       TIMESTAMP(3) NOT NULL;
ALTER TABLE "sites" ADD CONSTRAINT "sites_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sites" ADD CONSTRAINT "sites_name_chk" CHECK (length(btrim("name")) >= 1);
ALTER TABLE "sites" ADD CONSTRAINT "sites_city_chk" CHECK (length(btrim("city")) >= 1);
ALTER TABLE "sites" ADD CONSTRAINT "sites_country_chk" CHECK ("country" ~ '^[A-Z]{2}$');
CREATE INDEX "sites_category_order_idx" ON "sites" ("category_id", "visible", "display_order");

-- A project's photos and videos, sent whole by the admin. One stored file belongs to one project only.
CREATE TABLE "site_media" (
  "id"            UUID          NOT NULL,
  "site_id"       UUID          NOT NULL,
  "type"          "MediaType"   NOT NULL,
  "object_key"    TEXT          NOT NULL,
  "file_name"     VARCHAR(255),
  "caption"       VARCHAR(300),
  "display_order" INTEGER       NOT NULL DEFAULT 0,
  "created_at"    TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "site_media_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "site_media_object_key_key" ON "site_media" ("object_key");
CREATE INDEX "site_media_order_idx" ON "site_media" ("site_id", "display_order");
ALTER TABLE "site_media" ADD CONSTRAINT "site_media_site_id_fkey"
  FOREIGN KEY ("site_id") REFERENCES "sites"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "site_media" ADD CONSTRAINT "site_media_key_chk" CHECK (
  ("type" = 'image' AND "object_key" LIKE 'categories/%/project_image/%')
  OR ("type" = 'video' AND "object_key" LIKE 'categories/%/project_video/%')
);

-- ---------- Project updates ----------
CREATE TABLE "site_updates" (
  "id"           UUID                NOT NULL,
  "site_id"      UUID                NOT NULL,
  "title"        VARCHAR(200)        NOT NULL,
  "body_html"    TEXT                NOT NULL,
  "status"       "SiteUpdateStatus"  NOT NULL DEFAULT 'draft',
  "published_at" TIMESTAMP(3),
  "retracted_at" TIMESTAMP(3),
  "retracted_by" UUID,
  "created_by"   UUID                NOT NULL,
  "created_at"   TIMESTAMP(3)        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"   TIMESTAMP(3)        NOT NULL,
  CONSTRAINT "site_updates_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "site_updates_feed_idx" ON "site_updates" ("site_id", "status", "published_at", "id");
ALTER TABLE "site_updates" ADD CONSTRAINT "site_updates_site_id_fkey"
  FOREIGN KEY ("site_id") REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "site_updates" ADD CONSTRAINT "site_updates_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "site_updates" ADD CONSTRAINT "site_updates_retracted_by_fkey"
  FOREIGN KEY ("retracted_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "site_updates" ADD CONSTRAINT "site_updates_title_chk" CHECK (length(btrim("title")) >= 1);
-- A post says when it was published once it is no longer a draft, and when (and by whom) it was retracted exactly when it is retracted.
ALTER TABLE "site_updates" ADD CONSTRAINT "site_updates_published_chk" CHECK (("status" = 'draft') = ("published_at" IS NULL));
ALTER TABLE "site_updates" ADD CONSTRAINT "site_updates_retracted_chk"
  CHECK (("status" = 'retracted') = ("retracted_at" IS NOT NULL) AND ("retracted_at" IS NULL) = ("retracted_by" IS NULL));

-- Once published, a post never goes back to a draft, moves, changes author or publication time, or is deleted; it may be edited or
-- retracted. A retracted post never changes again.
CREATE FUNCTION "refuse_published_site_update_change"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" <> 'draft' THEN
      RAISE EXCEPTION 'A published or retracted project update cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD."status" = 'retracted' THEN
    RAISE EXCEPTION 'A retracted project update cannot be changed';
  END IF;
  IF OLD."status" = 'published' AND (
    NEW."status" = 'draft'
    OR NEW."published_at" IS DISTINCT FROM OLD."published_at"
    OR NEW."site_id" IS DISTINCT FROM OLD."site_id"
    OR NEW."created_by" IS DISTINCT FROM OLD."created_by"
  ) THEN
    RAISE EXCEPTION 'A published project update cannot be unpublished or moved';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "site_updates_published_frozen" BEFORE UPDATE OR DELETE ON "site_updates"
  FOR EACH ROW EXECUTE FUNCTION "refuse_published_site_update_change"();

-- An update's images (at most six, enforced by the service). One stored file belongs to one post only.
CREATE TABLE "site_update_images" (
  "id"            UUID          NOT NULL,
  "update_id"     UUID          NOT NULL,
  "object_key"    TEXT          NOT NULL,
  "file_name"     VARCHAR(255),
  "alt_text"      VARCHAR(300),
  "display_order" INTEGER       NOT NULL DEFAULT 0,
  "created_at"    TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "site_update_images_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "site_update_images_object_key_key" ON "site_update_images" ("object_key");
CREATE INDEX "site_update_images_order_idx" ON "site_update_images" ("update_id", "display_order");
ALTER TABLE "site_update_images" ADD CONSTRAINT "site_update_images_update_id_fkey"
  FOREIGN KEY ("update_id") REFERENCES "site_updates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "site_update_images" ADD CONSTRAINT "site_update_images_key_chk" CHECK ("object_key" LIKE 'categories/%/update_image/%');

-- A retracted post's images stay with it, frozen like the post (an edit replaces images by delete + insert).
CREATE FUNCTION "refuse_retracted_site_update_image_change"() RETURNS trigger AS $$
DECLARE
  parent_status "SiteUpdateStatus";
BEGIN
  SELECT "status" INTO parent_status FROM "site_updates" WHERE "id" = COALESCE(NEW."update_id", OLD."update_id");
  IF parent_status = 'retracted' THEN
    RAISE EXCEPTION 'A retracted project update''s images cannot be changed';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "site_update_images_retracted_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "site_update_images"
  FOR EACH ROW EXECUTE FUNCTION "refuse_retracted_site_update_image_change"();
