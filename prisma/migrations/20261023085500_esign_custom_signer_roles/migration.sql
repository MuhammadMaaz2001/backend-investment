-- Custom signer roles (status doc 7.7, Phase 3). A role besides the investor is `additional`, with its own key (e.g. guarantor), a label
-- and, optionally, the question the investor is asked about it. Existing rows are not touched (the freeze triggers stay as they are): an
-- investor or witness row keeps key NULL and is read as the role its role_key names. Adding columns fires no row trigger.
ALTER TABLE "esign_template_roles" ADD COLUMN "key" TEXT;
ALTER TABLE "esign_template_roles" ADD COLUMN "prompt" TEXT;
ALTER TABLE "esign_template_roles" ADD CONSTRAINT "esign_template_roles_key_format" CHECK ("key" IS NULL OR ("key" ~ '^[a-z][a-z0-9_]{0,39}$' AND "key" <> 'investor'));
ALTER TABLE "esign_template_roles" ADD CONSTRAINT "esign_template_roles_additional_named" CHECK (("role_key" = 'additional') = ("key" IS NOT NULL) AND ("role_key" <> 'additional' OR btrim(coalesce("label", '')) <> ''));
-- One role per key in a version: an additional role's own key, else the key its role_key names. (A CASE, not role_key::text: an enum-to-text
-- cast is not IMMUTABLE, so an index cannot use it. Key is NULL only for a non-additional role, so every other value is listed; a new enum
-- value needs adding here.)
CREATE UNIQUE INDEX "esign_template_roles_one_key" ON "esign_template_roles"("template_id", coalesce("key", CASE "role_key" WHEN 'investor' THEN 'investor' WHEN 'witness' THEN 'witness' WHEN 'me_now' THEN 'me_now' WHEN 'sender' THEN 'sender' WHEN 'agent' THEN 'agent' WHEN 'joint' THEN 'joint' END));
CREATE UNIQUE INDEX "esign_template_roles_one_label" ON "esign_template_roles"("template_id", lower(btrim("label"))) WHERE "label" IS NOT NULL;
