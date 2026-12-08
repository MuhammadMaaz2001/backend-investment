-- The e-sign builder (status doc 7.7). Written by hand, like every migration here.

-- What a version's PDF is, read from the file itself: each page's size in points ([{width, height}]) and the SHA-256 of the bytes.
-- NULL on versions registered before this migration; the service fills them from the PDF the first time it needs them (once, from NULL).
ALTER TABLE "esign_templates" ADD COLUMN "page_sizes" JSONB;
ALTER TABLE "esign_templates" ADD COLUMN "file_sha256" TEXT;
-- The version a draft was copied from ("new version from N"), and who first published it, when.
ALTER TABLE "esign_templates" ADD COLUMN "copied_from_id" UUID;
ALTER TABLE "esign_templates" ADD COLUMN "first_published_at" TIMESTAMP(3);
ALTER TABLE "esign_templates" ADD COLUMN "first_published_by" UUID;
ALTER TABLE "esign_templates" ADD CONSTRAINT "esign_templates_copied_from_id_fkey" FOREIGN KEY ("copied_from_id") REFERENCES "esign_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- At most one live version and one draft per template name.
CREATE UNIQUE INDEX "esign_templates_one_active_per_name" ON "esign_templates"("name") WHERE "status" = 'active';
CREATE UNIQUE INDEX "esign_templates_one_draft_per_name" ON "esign_templates"("name") WHERE "status" = 'draft';

-- A published or archived version never changes. The status moves allowed are draft -> active, active -> archived and archived -> active
-- (a rollback, through the same checks and approval); never back to draft, and a draft is never archived. The file facts and the first
-- publish may be filled once, from NULL.
CREATE FUNCTION esign_template_freeze() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'a published agreement template cannot be deleted'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'draft' AND NEW.status = 'archived' THEN RAISE EXCEPTION 'a draft agreement template cannot be archived'; END IF;
  IF OLD.status <> 'draft' THEN
    IF (NEW.name, NEW.version, NEW.base_file_url, NEW.display_name, NEW.copied_from_id) IS DISTINCT FROM (OLD.name, OLD.version, OLD.base_file_url, OLD.display_name, OLD.copied_from_id) THEN
      RAISE EXCEPTION 'a published agreement template cannot be changed';
    END IF;
    IF (OLD.page_sizes IS NOT NULL AND NEW.page_sizes IS DISTINCT FROM OLD.page_sizes)
       OR (OLD.file_sha256 IS NOT NULL AND NEW.file_sha256 IS DISTINCT FROM OLD.file_sha256)
       OR (OLD.first_published_at IS NOT NULL AND NEW.first_published_at IS DISTINCT FROM OLD.first_published_at)
       OR (OLD.first_published_by IS NOT NULL AND NEW.first_published_by IS DISTINCT FROM OLD.first_published_by) THEN
      RAISE EXCEPTION 'a published agreement template cannot be changed';
    END IF;
    IF NEW.status = 'draft' THEN RAISE EXCEPTION 'a published agreement template cannot return to draft'; END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER esign_templates_freeze BEFORE UPDATE OR DELETE ON "esign_templates" FOR EACH ROW EXECUTE FUNCTION esign_template_freeze();

-- Fields and roles change only while their version is a draft. FOR SHARE on the version serialises this with a publish (which locks it FOR UPDATE).
CREATE FUNCTION esign_template_child_freeze() RETURNS trigger AS $$
DECLARE s "EsignTemplateStatus";
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.template_id <> OLD.template_id THEN RAISE EXCEPTION 'a field or signer cannot move to another template'; END IF;
  SELECT status INTO s FROM esign_templates WHERE id = (CASE WHEN TG_OP = 'DELETE' THEN OLD.template_id ELSE NEW.template_id END) FOR SHARE;
  IF s <> 'draft' THEN RAISE EXCEPTION 'a published agreement template cannot be changed'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER esign_fields_freeze BEFORE INSERT OR UPDATE OR DELETE ON "esign_fields" FOR EACH ROW EXECUTE FUNCTION esign_template_child_freeze();
CREATE TRIGGER esign_template_roles_freeze BEFORE INSERT OR UPDATE OR DELETE ON "esign_template_roles" FOR EACH ROW EXECUTE FUNCTION esign_template_child_freeze();

-- A package's agreement, by template name (every new version of that name reaches it). No row = the default (master_investment_agreement).
-- Admin-only data in its own table: the investor package detail spreads the packages row.
CREATE TABLE "package_agreement_templates" (
  "package_id" UUID NOT NULL,
  "template_name" TEXT NOT NULL,
  "assigned_by" UUID NOT NULL,
  "assigned_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "package_agreement_templates_pkey" PRIMARY KEY ("package_id")
);
ALTER TABLE "package_agreement_templates" ADD CONSTRAINT "package_agreement_templates_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
