-- Slice 6: agents and commissions. Agent accounts carry a licence and a lapse state; investors are linked to agents through approved links; every activated, agent-attributed investment is
-- ASSESSED (the investor's running total under that agent, the tier, the outcome) and earns a commission or an explained "none"; commissions are paid in batches (one payment per agent) on the
-- shared outbound path; a clawback of a paid commission becomes a debt offset against the agent's later payments. See CLAUDE.md's agents entry.

DO $$ BEGIN IF EXISTS (SELECT 1 FROM "commissions") THEN RAISE EXCEPTION 'commissions already holds rows; this migration assumes it is empty'; END IF; END $$;

CREATE TYPE "AgentReferralSource" AS ENUM ('referral_code', 'admin_assignment', 'admin_relink');

CREATE TYPE "AgentReferralLinkStatus" AS ENUM ('pending_approval', 'approved', 'superseded', 'rejected', 'withdrawn');

CREATE TYPE "AgentLapseReason" AS ENUM ('licence_expired', 'capability_target_missed', 'admin_set');

CREATE TYPE "CommissionBatchStatus" AS ENUM ('draft', 'pending_approval', 'approved', 'rejected', 'withdrawn');

CREATE TYPE "CommissionPaymentStatus" AS ENUM ('scheduled', 'pending_approval', 'approved', 'held', 'sent', 'paid', 'settled_by_offset', 'failed', 'returned', 'cancelled');

CREATE TYPE "CommissionHoldReason" AS ENUM ('agent_not_active', 'agent_lapsed', 'no_bank_account', 'bank_details_not_valid', 'bank_details_changed', 'admin_hold', 'returned_by_bank');

CREATE TYPE "CommissionDebtStatus" AS ENUM ('open', 'recovered', 'written_off');

CREATE TYPE "CommissionAssessmentOutcome" AS ENUM ('commission', 'below_floor', 'agent_lapsed', 'reinvestment');

CREATE TYPE "CommissionEventType" AS ENUM ('accrued', 'batched', 'batch_withdrawn', 'approved', 'paid', 'payment_returned', 'clawed_back', 'debt_opened', 'debt_recovered', 'debt_written_off');

CREATE FUNCTION refuse_append_only_change() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END; $$ LANGUAGE plpgsql;

ALTER TABLE "agent_profiles" ADD COLUMN "licence_number" TEXT, ADD COLUMN "licence_authority" TEXT, ADD COLUMN "licence_expires_on" DATE, ADD COLUMN "licence_alerted_at" TIMESTAMP(3), ADD COLUMN "lapsed_at" TIMESTAMP(3), ADD COLUMN "lapse_reason" "AgentLapseReason", ADD COLUMN "lapse_note" TEXT, ADD COLUMN "lapsed_by" UUID, ADD COLUMN "capability_period_started_on" DATE, ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ADD CONSTRAINT "agent_profiles_lapse_chk" CHECK (("lapsed_at" IS NULL) = ("lapse_reason" IS NULL));

ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_lapsed_by_fkey" FOREIGN KEY ("lapsed_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "agent_lapse_events" ("id" UUID NOT NULL, "agent_id" UUID NOT NULL, "type" TEXT NOT NULL, "reason" "AgentLapseReason", "note" TEXT, "actor_id" UUID, "actor_kind" "InvestmentEventActorKind" NOT NULL, "created_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "agent_lapse_events_pkey" PRIMARY KEY ("id"), CONSTRAINT "agent_lapse_events_type_chk" CHECK (("type" = 'lapsed' AND "reason" IS NOT NULL) OR ("type" = 'reinstated' AND "note" IS NOT NULL AND "actor_kind" = 'admin')));

CREATE INDEX "agent_lapse_events_agent_idx" ON "agent_lapse_events"("agent_id", "created_at");

ALTER TABLE "agent_lapse_events" ADD CONSTRAINT "agent_lapse_events_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "agent_lapse_events_append_only" BEFORE UPDATE OR DELETE ON "agent_lapse_events" FOR EACH ROW EXECUTE FUNCTION refuse_append_only_change();

CREATE TABLE "agent_capability_periods" ("id" UUID NOT NULL, "agent_id" UUID NOT NULL, "period_start" DATE NOT NULL, "period_end" DATE NOT NULL, "eligible_investors" INTEGER NOT NULL, "cleared_capital" DECIMAL(18,2) NOT NULL, "target_investors" INTEGER, "target_cleared_capital" DECIMAL(18,2), "met" BOOLEAN NOT NULL, "lapse_event_id" UUID, "evaluated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "agent_capability_periods_pkey" PRIMARY KEY ("id"), CONSTRAINT "agent_capability_periods_dates_chk" CHECK ("period_end" > "period_start"));

CREATE UNIQUE INDEX "agent_capability_periods_agent_start_key" ON "agent_capability_periods"("agent_id", "period_start");

ALTER TABLE "agent_capability_periods" ADD CONSTRAINT "agent_capability_periods_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "agent_capability_periods_lapse_fkey" FOREIGN KEY ("lapse_event_id") REFERENCES "agent_lapse_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "agent_capability_periods_append_only" BEFORE UPDATE OR DELETE ON "agent_capability_periods" FOR EACH ROW EXECUTE FUNCTION refuse_append_only_change();

ALTER TABLE "commission_tiers" ADD COLUMN "updated_by" UUID, ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ADD CONSTRAINT "commission_tiers_range_chk" CHECK ("min_amount" >= 0 AND ("max_amount" IS NULL OR "max_amount" > "min_amount") AND "rate" >= 0 AND "rate" <= 100);

ALTER TABLE "commission_tiers" ADD CONSTRAINT "commission_tiers_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "commission_tiers_active_min_key" ON "commission_tiers"("min_amount") WHERE "active";

CREATE TABLE "commission_settings" ("id" BOOLEAN NOT NULL DEFAULT true, "floor_amount" DECIMAL(18,2), "payable_after_days" INTEGER, "clawback_period_months" INTEGER, "minimum_payment" DECIMAL(18,2), "hold_payment_while_lapsed" BOOLEAN, "tax_withholding_pct" DECIMAL(5,2), "capability_min_investors" INTEGER, "capability_min_cleared_capital" DECIMAL(18,2), "capability_review_months" INTEGER, "licence_alert_days" INTEGER, "updated_by" UUID NOT NULL, "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "commission_settings_pkey" PRIMARY KEY ("id"), CONSTRAINT "commission_settings_singleton_chk" CHECK ("id"), CONSTRAINT "commission_settings_values_chk" CHECK (("floor_amount" IS NULL OR "floor_amount" >= 0) AND ("payable_after_days" IS NULL OR "payable_after_days" >= 0) AND ("clawback_period_months" IS NULL OR "clawback_period_months" >= 0) AND ("minimum_payment" IS NULL OR "minimum_payment" >= 0) AND ("capability_min_investors" IS NULL OR "capability_min_investors" >= 0) AND ("capability_min_cleared_capital" IS NULL OR "capability_min_cleared_capital" >= 0) AND ("capability_review_months" IS NULL OR "capability_review_months" >= 1) AND ("licence_alert_days" IS NULL OR "licence_alert_days" >= 1)), CONSTRAINT "commission_settings_no_tax_yet_chk" CHECK ("tax_withholding_pct" IS NULL OR "tax_withholding_pct" = 0), CONSTRAINT "commission_settings_targets_need_period_chk" CHECK (("capability_min_investors" IS NULL AND "capability_min_cleared_capital" IS NULL) OR "capability_review_months" IS NOT NULL));

ALTER TABLE "commission_settings" ADD CONSTRAINT "commission_settings_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "agent_referral_links" ("id" UUID NOT NULL, "investor_id" UUID NOT NULL, "agent_id" UUID, "previous_agent_id" UUID, "source" "AgentReferralSource" NOT NULL, "status" "AgentReferralLinkStatus" NOT NULL, "effective_from" DATE NOT NULL, "reason" TEXT, "consent_given" BOOLEAN NOT NULL DEFAULT false, "consent_method" TEXT, "consent_recorded_on" DATE, "consent_note" TEXT, "requested_by" UUID, "approval_request_id" UUID, "created_at" TIMESTAMP(3) NOT NULL, "decided_at" TIMESTAMP(3), "applied_at" TIMESTAMP(3), CONSTRAINT "agent_referral_links_pkey" PRIMARY KEY ("id"), CONSTRAINT "agent_referral_links_admin_chk" CHECK ("source" = 'referral_code' OR ("reason" IS NOT NULL AND "consent_given" AND "consent_method" IS NOT NULL AND "consent_recorded_on" IS NOT NULL AND "requested_by" IS NOT NULL)), CONSTRAINT "agent_referral_links_code_chk" CHECK ("source" <> 'referral_code' OR ("status" = 'approved' AND "agent_id" IS NOT NULL)));

CREATE INDEX "agent_referral_links_investor_idx" ON "agent_referral_links"("investor_id", "effective_from");

CREATE INDEX "agent_referral_links_agent_idx" ON "agent_referral_links"("agent_id");

CREATE UNIQUE INDEX "agent_referral_links_one_pending_key" ON "agent_referral_links"("investor_id") WHERE "status" = 'pending_approval';

ALTER TABLE "agent_referral_links" ADD CONSTRAINT "agent_referral_links_investor_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "agent_referral_links_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "agent_referral_links_previous_fkey" FOREIGN KEY ("previous_agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "agent_referral_links_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "agent_bank_accounts" ("id" UUID NOT NULL, "agent_id" UUID NOT NULL, "legal_name" TEXT NOT NULL, "first_name" TEXT, "last_name" TEXT, "address_street" TEXT, "address_city" TEXT, "address_state" TEXT, "address_postcode" TEXT, "address_country" TEXT, "bank_details_enc" JSONB NOT NULL, "details_changed_at" TIMESTAMP(3), "validation_status" "BankValidationStatus" NOT NULL DEFAULT 'not_validated', "validated_at" TIMESTAMP(3), "validation_message" TEXT, "created_at" TIMESTAMP(3) NOT NULL, "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "agent_bank_accounts_pkey" PRIMARY KEY ("id"), CONSTRAINT "agent_bank_accounts_enc_chk" CHECK (jsonb_typeof("bank_details_enc") = 'string' AND ("bank_details_enc" #>> '{}') LIKE 'bx1.%'));

CREATE UNIQUE INDEX "agent_bank_accounts_agent_key" ON "agent_bank_accounts"("agent_id");

ALTER TABLE "agent_bank_accounts" ADD CONSTRAINT "agent_bank_accounts_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "agent_bank_pending_changes" ("id" UUID NOT NULL, "agent_id" UUID NOT NULL, "proposed_enc" JSONB NOT NULL, "code_hash" TEXT NOT NULL, "attempts" INTEGER NOT NULL DEFAULT 0, "sends" INTEGER NOT NULL DEFAULT 1, "last_sent_at" TIMESTAMP(3) NOT NULL, "expires_at" TIMESTAMP(3) NOT NULL, "status" "InvestingAccountPendingStatus" NOT NULL DEFAULT 'pending', "requested_ip" TEXT, "created_at" TIMESTAMP(3) NOT NULL, "resolved_at" TIMESTAMP(3), CONSTRAINT "agent_bank_pending_changes_pkey" PRIMARY KEY ("id"), CONSTRAINT "agent_bank_pending_enc_chk" CHECK (jsonb_typeof("proposed_enc") = 'string' AND ("proposed_enc" #>> '{}') LIKE 'bx1.%'));

CREATE UNIQUE INDEX "agent_bank_pending_one_live_key" ON "agent_bank_pending_changes"("agent_id") WHERE "status" = 'pending';

ALTER TABLE "agent_bank_pending_changes" ADD CONSTRAINT "agent_bank_pending_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "agent_bank_account_changes" ("id" UUID NOT NULL, "agent_id" UUID NOT NULL, "kind" TEXT NOT NULL, "changed_fields" TEXT[] NOT NULL, "after_masked" JSONB NOT NULL, "via_code" BOOLEAN NOT NULL, "created_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "agent_bank_account_changes_pkey" PRIMARY KEY ("id"));

CREATE INDEX "agent_bank_account_changes_agent_idx" ON "agent_bank_account_changes"("agent_id", "created_at");

ALTER TABLE "agent_bank_account_changes" ADD CONSTRAINT "agent_bank_account_changes_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "agent_bank_account_changes_append_only" BEFORE UPDATE OR DELETE ON "agent_bank_account_changes" FOR EACH ROW EXECUTE FUNCTION refuse_append_only_change();

CREATE TABLE "commission_batches" ("id" UUID NOT NULL, "reference" TEXT NOT NULL, "status" "CommissionBatchStatus" NOT NULL DEFAULT 'draft', "as_of_date" DATE NOT NULL, "minimum_payment" DECIMAL(18,2) NOT NULL, "built_by" UUID, "approval_request_id" UUID, "raised_by" UUID, "raised_at" TIMESTAMP(3), "decided_at" TIMESTAMP(3), "created_at" TIMESTAMP(3) NOT NULL, "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "commission_batches_pkey" PRIMARY KEY ("id"));

CREATE UNIQUE INDEX "commission_batches_reference_key" ON "commission_batches"("reference");

CREATE UNIQUE INDEX "commission_batches_one_draft_key" ON "commission_batches"((true)) WHERE "status" = 'draft';

CREATE TABLE "commission_payments" ("id" UUID NOT NULL, "batch_id" UUID NOT NULL, "agent_id" UUID NOT NULL, "status" "CommissionPaymentStatus" NOT NULL DEFAULT 'scheduled', "commission_amount" DECIMAL(18,2) NOT NULL, "offset_amount" DECIMAL(18,2) NOT NULL DEFAULT 0, "gross_amount" DECIMAL(18,2) NOT NULL, "tax_withheld" DECIMAL(18,2) NOT NULL DEFAULT 0, "net_amount" DECIMAL(18,2) NOT NULL, "held_reason" "CommissionHoldReason", "held_note" TEXT, "held_by" UUID, "held_at" TIMESTAMP(3), "approved_destination" JSONB, "payment_transaction_id" UUID, "paid_date" DATE, "ledger_transaction_id" UUID, "returned_at" TIMESTAMP(3), "created_at" TIMESTAMP(3) NOT NULL, "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "commission_payments_pkey" PRIMARY KEY ("id"), CONSTRAINT "commission_payments_amounts_chk" CHECK ("commission_amount" >= 0 AND "offset_amount" >= 0 AND "gross_amount" >= 0 AND "net_amount" >= 0 AND "gross_amount" = "commission_amount" - "offset_amount" AND "net_amount" = "gross_amount" - "tax_withheld"), CONSTRAINT "commission_payments_no_tax_yet_chk" CHECK ("tax_withheld" = 0), CONSTRAINT "commission_payments_held_chk" CHECK (("status" = 'held') = ("held_reason" IS NOT NULL)));

CREATE UNIQUE INDEX "commission_payments_batch_agent_key" ON "commission_payments"("batch_id", "agent_id");

CREATE INDEX "commission_payments_status_idx" ON "commission_payments"("status");

ALTER TABLE "commission_payments" ADD CONSTRAINT "commission_payments_batch_fkey" FOREIGN KEY ("batch_id") REFERENCES "commission_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commission_payments_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commission_payments_payment_fkey" FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commission_payments_ledger_fkey" FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "commission_assessments" ("id" UUID NOT NULL, "investment_id" UUID NOT NULL, "agent_id" UUID NOT NULL, "investor_id" UUID NOT NULL, "outcome" "CommissionAssessmentOutcome" NOT NULL, "base_amount" DECIMAL(18,2) NOT NULL, "counts_toward_total" BOOLEAN NOT NULL, "running_total_before" DECIMAL(18,2) NOT NULL, "running_total_after" DECIMAL(18,2) NOT NULL, "floor_amount" DECIMAL(18,2) NOT NULL, "rules" JSONB NOT NULL, "assessed_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "commission_assessments_pkey" PRIMARY KEY ("id"), CONSTRAINT "commission_assessments_amounts_chk" CHECK ("base_amount" > 0 AND "running_total_before" >= 0 AND "running_total_after" = "running_total_before" + CASE WHEN "counts_toward_total" THEN "base_amount" ELSE 0 END), CONSTRAINT "commission_assessments_reinvestment_chk" CHECK (("outcome" = 'reinvestment') = (NOT "counts_toward_total")));

CREATE UNIQUE INDEX "commission_assessments_investment_key" ON "commission_assessments"("investment_id");

CREATE INDEX "commission_assessments_agent_investor_idx" ON "commission_assessments"("agent_id", "investor_id", "assessed_at");

ALTER TABLE "commission_assessments" ADD CONSTRAINT "commission_assessments_investment_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commission_assessments_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commission_assessments_investor_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "commission_assessments_append_only" BEFORE UPDATE OR DELETE ON "commission_assessments" FOR EACH ROW EXECUTE FUNCTION refuse_append_only_change();

ALTER TABLE "commissions" ADD COLUMN "investor_id" UUID NOT NULL, ADD COLUMN "assessment_id" UUID NOT NULL, ADD COLUMN "base_amount" DECIMAL(18,2) NOT NULL, ADD COLUMN "tier_min_amount" DECIMAL(18,2) NOT NULL, ADD COLUMN "tier_max_amount" DECIMAL(18,2), ADD COLUMN "payable_from" DATE NOT NULL, ADD COLUMN "clawback_until" DATE NOT NULL, ADD COLUMN "payment_id" UUID, ADD COLUMN "paid_at" TIMESTAMP(3), ADD COLUMN "paid_ledger_transaction_id" UUID, ADD COLUMN "clawed_back_at" TIMESTAMP(3), ADD COLUMN "clawback_ledger_transaction_id" UUID, ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL, ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL;

ALTER TABLE "commissions" ADD CONSTRAINT "commissions_one_per_investment_key" UNIQUE ("investment_id"), ADD CONSTRAINT "commissions_one_per_assessment_key" UNIQUE ("assessment_id"), ADD CONSTRAINT "commissions_amounts_chk" CHECK ("amount" > 0 AND "base_amount" > 0 AND "rate" > 0 AND "rate" <= 100), ADD CONSTRAINT "commissions_paid_chk" CHECK (("status" = 'paid') = ("paid_at" IS NOT NULL)), ADD CONSTRAINT "commissions_clawback_chk" CHECK (("status" = 'clawed_back') = ("clawed_back_at" IS NOT NULL AND "clawback_reason" IS NOT NULL));

ALTER TABLE "commissions" ADD CONSTRAINT "commissions_investor_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commissions_assessment_fkey" FOREIGN KEY ("assessment_id") REFERENCES "commission_assessments"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commissions_payment_fkey" FOREIGN KEY ("payment_id") REFERENCES "commission_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commissions_paid_ledger_fkey" FOREIGN KEY ("paid_ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commissions_clawback_ledger_fkey" FOREIGN KEY ("clawback_ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "commissions_agent_status_idx" ON "commissions"("agent_id", "status");

CREATE INDEX "commissions_payment_idx" ON "commissions"("payment_id") WHERE "payment_id" IS NOT NULL;

CREATE FUNCTION commissions_frozen() RETURNS trigger AS $$ BEGIN IF NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.investment_id IS DISTINCT FROM OLD.investment_id OR NEW.investor_id IS DISTINCT FROM OLD.investor_id OR NEW.assessment_id IS DISTINCT FROM OLD.assessment_id OR NEW.tier_id IS DISTINCT FROM OLD.tier_id OR NEW.rate IS DISTINCT FROM OLD.rate OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.base_amount IS DISTINCT FROM OLD.base_amount OR NEW.tier_min_amount IS DISTINCT FROM OLD.tier_min_amount OR NEW.tier_max_amount IS DISTINCT FROM OLD.tier_max_amount OR NEW.payable_from IS DISTINCT FROM OLD.payable_from OR NEW.clawback_until IS DISTINCT FROM OLD.clawback_until OR NEW.ledger_transaction_id IS DISTINCT FROM OLD.ledger_transaction_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN RAISE EXCEPTION 'what a commission was earned on cannot change'; END IF; IF OLD.status = 'clawed_back' AND NEW.status IS DISTINCT FROM OLD.status THEN RAISE EXCEPTION 'a clawed-back commission cannot change'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TRIGGER "commissions_frozen_trg" BEFORE UPDATE ON "commissions" FOR EACH ROW EXECUTE FUNCTION commissions_frozen();

CREATE TABLE "commission_debts" ("id" UUID NOT NULL, "agent_id" UUID NOT NULL, "commission_id" UUID NOT NULL, "amount" DECIMAL(18,2) NOT NULL, "recovered_amount" DECIMAL(18,2) NOT NULL DEFAULT 0, "status" "CommissionDebtStatus" NOT NULL DEFAULT 'open', "reason" TEXT NOT NULL, "written_off_by" UUID, "written_off_reason" TEXT, "created_at" TIMESTAMP(3) NOT NULL, "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "commission_debts_pkey" PRIMARY KEY ("id"), CONSTRAINT "commission_debts_amounts_chk" CHECK ("amount" > 0 AND "recovered_amount" >= 0 AND "recovered_amount" <= "amount"), CONSTRAINT "commission_debts_state_chk" CHECK (("status" = 'written_off') = ("written_off_by" IS NOT NULL AND "written_off_reason" IS NOT NULL) AND ("status" <> 'recovered' OR "recovered_amount" = "amount")));

CREATE UNIQUE INDEX "commission_debts_commission_key" ON "commission_debts"("commission_id");

CREATE INDEX "commission_debts_agent_status_idx" ON "commission_debts"("agent_id", "status");

ALTER TABLE "commission_debts" ADD CONSTRAINT "commission_debts_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commission_debts_commission_fkey" FOREIGN KEY ("commission_id") REFERENCES "commissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commission_debts_written_off_by_fkey" FOREIGN KEY ("written_off_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "commission_debt_offsets" ("id" UUID NOT NULL, "debt_id" UUID NOT NULL, "payment_id" UUID NOT NULL, "amount" DECIMAL(18,2) NOT NULL, "created_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "commission_debt_offsets_pkey" PRIMARY KEY ("id"), CONSTRAINT "commission_debt_offsets_amount_chk" CHECK ("amount" > 0));

CREATE UNIQUE INDEX "commission_debt_offsets_debt_payment_key" ON "commission_debt_offsets"("debt_id", "payment_id");

ALTER TABLE "commission_debt_offsets" ADD CONSTRAINT "commission_debt_offsets_debt_fkey" FOREIGN KEY ("debt_id") REFERENCES "commission_debts"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "commission_debt_offsets_payment_fkey" FOREIGN KEY ("payment_id") REFERENCES "commission_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "commission_debt_offsets_append_only" BEFORE UPDATE OR DELETE ON "commission_debt_offsets" FOR EACH ROW EXECUTE FUNCTION refuse_append_only_change();

CREATE TABLE "commission_events" ("id" UUID NOT NULL, "commission_id" UUID NOT NULL, "type" "CommissionEventType" NOT NULL, "from_status" "CommissionStatus", "to_status" "CommissionStatus", "actor_id" UUID, "actor_kind" "InvestmentEventActorKind" NOT NULL, "metadata" JSONB NOT NULL DEFAULT '{}', "created_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "commission_events_pkey" PRIMARY KEY ("id"));

CREATE INDEX "commission_events_commission_idx" ON "commission_events"("commission_id", "created_at");

ALTER TABLE "commission_events" ADD CONSTRAINT "commission_events_commission_fkey" FOREIGN KEY ("commission_id") REFERENCES "commissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "commission_events_append_only" BEFORE UPDATE OR DELETE ON "commission_events" FOR EACH ROW EXECUTE FUNCTION refuse_append_only_change();

CREATE TABLE "agent_notes" ("id" UUID NOT NULL, "agent_id" UUID NOT NULL, "investor_id" UUID, "body" TEXT NOT NULL, "remind_on" DATE, "done_at" TIMESTAMP(3), "created_at" TIMESTAMP(3) NOT NULL, "updated_at" TIMESTAMP(3) NOT NULL, CONSTRAINT "agent_notes_pkey" PRIMARY KEY ("id"));

CREATE INDEX "agent_notes_agent_idx" ON "agent_notes"("agent_id", "created_at");

ALTER TABLE "agent_notes" ADD CONSTRAINT "agent_notes_agent_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD CONSTRAINT "agent_notes_investor_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
