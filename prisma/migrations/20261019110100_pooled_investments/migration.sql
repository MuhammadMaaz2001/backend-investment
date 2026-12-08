-- Pooled investments: an investor under a package's minimum accepts a pooling disclaimer, and an admin groups 2-3 such investments of one package into a pool (4 only by the super admin).
-- One approval activates the whole pool; each member keeps its own principal and returns, so the pool has no ledger account of its own.

CREATE TYPE "InvestmentPoolStatus" AS ENUM ('forming', 'awaiting_approval', 'active', 'dissolved');

CREATE TYPE "InvestmentPoolEventType" AS ENUM ('created', 'member_added', 'member_removed', 'ready', 'approval_withdrawn', 'reopened', 'activated', 'dissolved');

CREATE SEQUENCE "investment_pool_reference_seq" START 1001;

CREATE TABLE "investment_pools" (
  "id" UUID NOT NULL,
  "internal_ref" TEXT NOT NULL,
  "package_id" UUID NOT NULL,
  "chosen_tenure_years" INTEGER,
  "status" "InvestmentPoolStatus" NOT NULL DEFAULT 'forming',
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  "last_changed_by" UUID NOT NULL,
  "last_changed_at" TIMESTAMP(3) NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  "activated_at" TIMESTAMP(3),
  "dissolved_at" TIMESTAMP(3),
  "dissolved_reason" TEXT,
  CONSTRAINT "investment_pools_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investment_pools_tenure_chk" CHECK ("chosen_tenure_years" IS NULL OR "chosen_tenure_years" BETWEEN 1 AND 5),
  CONSTRAINT "investment_pools_state_chk" CHECK (("status" = 'active') = ("activated_at" IS NOT NULL) AND ("status" = 'dissolved') = ("dissolved_at" IS NOT NULL))
);

CREATE UNIQUE INDEX "investment_pools_internal_ref_key" ON "investment_pools"("internal_ref");

CREATE INDEX "investment_pools_package_id_status_idx" ON "investment_pools"("package_id", "status");

ALTER TABLE "investment_pools" ADD CONSTRAINT "investment_pools_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "investment_pools" ADD CONSTRAINT "investment_pools_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "investment_pools" ADD CONSTRAINT "investment_pools_last_changed_by_fkey" FOREIGN KEY ("last_changed_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "investment_pool_events" (
  "id" UUID NOT NULL,
  "pool_id" UUID NOT NULL,
  "investment_id" UUID,
  "type" "InvestmentPoolEventType" NOT NULL,
  "actor_id" UUID,
  "actor_kind" "InvestmentEventActorKind" NOT NULL,
  "reason" TEXT,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "investment_pool_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "investment_pool_events_pool_id_created_at_idx" ON "investment_pool_events"("pool_id", "created_at");

CREATE INDEX "investment_pool_events_investment_id_created_at_idx" ON "investment_pool_events"("investment_id", "created_at");

ALTER TABLE "investment_pool_events" ADD CONSTRAINT "investment_pool_events_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "investment_pools"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "investment_pool_events" ADD CONSTRAINT "investment_pool_events_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION refuse_pool_event_change() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'investment_pool_events is append-only'; END; $$ LANGUAGE plpgsql;

CREATE TRIGGER investment_pool_events_append_only BEFORE UPDATE OR DELETE ON "investment_pool_events" FOR EACH ROW EXECUTE FUNCTION refuse_pool_event_change();

-- No row means the defaults: no disclaimer authored (pooling unavailable), a 1000.00 minimum per member, a first alert after 14 days and a repeat every 7.
CREATE TABLE "pooling_settings" (
  "id" BOOLEAN NOT NULL DEFAULT true,
  "disclaimer_html" TEXT,
  "version" INTEGER NOT NULL DEFAULT 0,
  "min_member_amount" DECIMAL(18,2),
  "waiting_alert_after_days" INTEGER,
  "waiting_alert_repeat_days" INTEGER,
  "updated_by" UUID NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "pooling_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pooling_settings_singleton_chk" CHECK ("id"),
  CONSTRAINT "pooling_settings_min_member_chk" CHECK ("min_member_amount" IS NULL OR "min_member_amount" > 0),
  CONSTRAINT "pooling_settings_alert_days_chk" CHECK (("waiting_alert_after_days" IS NULL OR "waiting_alert_after_days" >= 1) AND ("waiting_alert_repeat_days" IS NULL OR "waiting_alert_repeat_days" >= 1))
);

ALTER TABLE "pooling_settings" ADD CONSTRAINT "pooling_settings_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "investments" ADD COLUMN "pool_id" UUID, ADD COLUMN "pooling_accepted_at" TIMESTAMP(3), ADD COLUMN "pooling_accepted_text" TEXT;

ALTER TABLE "investments" ADD COLUMN "pool_wait_alerted_at" TIMESTAMP(3);

ALTER TABLE "investments" ADD CONSTRAINT "investments_pooling_accepted_chk" CHECK (("pooling_accepted_at" IS NULL) = ("pooling_accepted_text" IS NULL));

ALTER TABLE "investments" ADD CONSTRAINT "investments_pool_needs_consent_chk" CHECK ("pool_id" IS NULL OR "pooling_accepted_at" IS NOT NULL);

ALTER TABLE "investments" ADD CONSTRAINT "investments_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "investment_pools"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "investments_pool_id_idx" ON "investments"("pool_id") WHERE "pool_id" IS NOT NULL;

CREATE INDEX "investments_unassigned_pooled_idx" ON "investments"("created_at") WHERE "pooling_accepted_at" IS NOT NULL AND "pool_id" IS NULL;

CREATE FUNCTION investments_pool_rules() RETURNS trigger AS $$ DECLARE target RECORD; BEGIN IF TG_OP = 'UPDATE' AND OLD.status <> 'draft' AND (NEW.pooling_accepted_at IS DISTINCT FROM OLD.pooling_accepted_at OR NEW.pooling_accepted_text IS DISTINCT FROM OLD.pooling_accepted_text) THEN RAISE EXCEPTION 'pooling consent cannot change after the draft stage'; END IF; IF TG_OP = 'UPDATE' AND OLD.status IN ('active', 'matured', 'withdrawn') AND NEW.pool_id IS DISTINCT FROM OLD.pool_id THEN RAISE EXCEPTION 'an activated investment cannot change pool'; END IF; IF NEW.pool_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.pool_id IS DISTINCT FROM OLD.pool_id) THEN SELECT p.package_id, p.status INTO target FROM investment_pools p WHERE p.id = NEW.pool_id; IF target.package_id IS DISTINCT FROM NEW.package_id THEN RAISE EXCEPTION 'a pool holds one package only'; END IF; IF target.status NOT IN ('forming', 'awaiting_approval') THEN RAISE EXCEPTION 'this pool is closed to new members'; END IF; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TRIGGER investments_pool_rules_trg BEFORE INSERT OR UPDATE OF pool_id, pooling_accepted_at, pooling_accepted_text ON "investments" FOR EACH ROW EXECUTE FUNCTION investments_pool_rules();

CREATE FUNCTION investment_pools_final() RETURNS trigger AS $$ BEGIN IF OLD.status IN ('active', 'dissolved') AND NEW.status IS DISTINCT FROM OLD.status THEN RAISE EXCEPTION 'a finished pool cannot change'; END IF; IF NEW.package_id IS DISTINCT FROM OLD.package_id OR NEW.chosen_tenure_years IS DISTINCT FROM OLD.chosen_tenure_years THEN RAISE EXCEPTION 'a pool''s package and tenure cannot change'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TRIGGER investment_pools_final_trg BEFORE UPDATE ON "investment_pools" FOR EACH ROW EXECUTE FUNCTION investment_pools_final();
