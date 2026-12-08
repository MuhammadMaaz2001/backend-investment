-- Structured payload storage for callout/metrics content blocks (see CLAUDE.md's "package
-- content blocks — callout/metrics" entry). richtext/table sections keep using the existing
-- `content` text column exactly as before, untouched by this migration; callout/metrics use
-- this new nullable JSONB column instead of stringifying a structured payload into the same
-- column that other block types use for raw HTML. Additive + nullable, no backfill needed:
-- every existing row is richtext or table today, so every one of them correctly gets NULL here.
ALTER TABLE "package_sections" ADD COLUMN "block_data" JSONB;
