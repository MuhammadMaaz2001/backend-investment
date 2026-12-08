-- Explicit discriminator between gallery-attached PackageMedia rows and freestanding
-- rich-text content-media rows, replacing the ambiguous "galleryId IS NULL" convention.
-- Default false is correct for every existing row: as of this migration every package_media
-- row in this DB has gallery_id set (confirmed via direct query before writing this migration
-- -- 12/12 rows), so there is nothing to backfill to true. The explicit UPDATE below is kept
-- for correctness/documentation rather than relying on the column default alone, in case rows
-- with a null gallery_id ever existed uncounted.
ALTER TABLE "package_media" ADD COLUMN "is_content_media" BOOLEAN NOT NULL DEFAULT false;

UPDATE "package_media" SET "is_content_media" = true WHERE "gallery_id" IS NULL;
