-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('active', 'inactive', 'pending_kyc', 'suspended');

-- CreateEnum
CREATE TYPE "RiskLevel" AS ENUM ('low', 'medium', 'high');

-- CreateEnum
CREATE TYPE "InvestingAccountType" AS ENUM ('individual', 'company');

-- CreateEnum
CREATE TYPE "KycType" AS ENUM ('individual', 'business');

-- CreateEnum
CREATE TYPE "KycProfileStatus" AS ENUM ('draft', 'submitted', 'under_review', 'approved', 'rejected', 'more_info_requested');

-- CreateEnum
CREATE TYPE "KycStep" AS ENUM ('basic_info', 'investor_type', 'identity', 'face', 'address', 'source_of_funds', 'review');

-- CreateEnum
CREATE TYPE "KycDocOwnerType" AS ENUM ('applicant', 'director', 'ubo', 'beneficial_owner', 'company');

-- CreateEnum
CREATE TYPE "KycDocumentType" AS ENUM ('passport', 'national_id', 'driving_license', 'proof_of_address', 'company_reg_cert', 'trade_license', 'moa_aoa', 'bank_statement', 'tax_certificate', 'financial_statements', 'board_resolution', 'power_of_attorney', 'cap_table', 'ubo_declaration', 'salary_slip', 'property_deed', 'inheritance_doc', 'fatca_crs');

-- CreateEnum
CREATE TYPE "KycDocCategory" AS ENUM ('identity', 'address', 'source_of_funds', 'company', 'authorization');

-- CreateEnum
CREATE TYPE "KycDocumentStatus" AS ENUM ('pending', 'verified', 'rejected', 'expired');

-- CreateEnum
CREATE TYPE "KycVerificationType" AS ENUM ('face_liveness', 'document_ocr', 'video_kyc');

-- CreateEnum
CREATE TYPE "KycProvider" AS ENUM ('sumsub', 'shufti', 'manual');

-- CreateEnum
CREATE TYPE "KycVerificationResult" AS ENUM ('passed', 'failed', 'manual_review');

-- CreateEnum
CREATE TYPE "SourceOfFundsType" AS ENUM ('salary', 'business_income', 'investment_returns', 'property_sale', 'inheritance_gift', 'other');

-- CreateEnum
CREATE TYPE "ScreeningSubjectType" AS ENUM ('applicant', 'director', 'ubo');

-- CreateEnum
CREATE TYPE "ScreeningType" AS ENUM ('sanctions', 'pep', 'adverse_media');

-- CreateEnum
CREATE TYPE "ScreeningResultValue" AS ENUM ('clear', 'potential_match', 'confirmed_match');

-- CreateEnum
CREATE TYPE "KycDecision" AS ENUM ('approve', 'reject', 'request_more_info');

-- CreateEnum
CREATE TYPE "Jurisdiction" AS ENUM ('UK', 'Pakistan', 'UAE', 'Kenya');

-- CreateEnum
CREATE TYPE "PayoutCadence" AS ENUM ('quarterly', 'half_yearly', 'yearly');

-- CreateEnum
CREATE TYPE "PackageStatus" AS ENUM ('draft', 'published', 'archived');

-- CreateEnum
CREATE TYPE "MediaType" AS ENUM ('image', 'video');

-- CreateEnum
CREATE TYPE "BlockType" AS ENUM ('richtext', 'table', 'metrics', 'callout');

-- CreateEnum
CREATE TYPE "PayoutFrequency" AS ENUM ('quarterly', 'half_yearly', 'yearly');

-- CreateEnum
CREATE TYPE "InvestmentStatus" AS ENUM ('draft', 'docs_signed', 'pending_funding', 'funding_received', 'pending_approval', 'active', 'matured', 'withdrawn', 'cancelled');

-- CreateEnum
CREATE TYPE "LedgerOwnerType" AS ENUM ('investor', 'package', 'category', 'agent', 'platform');

-- CreateEnum
CREATE TYPE "LedgerAccountType" AS ENUM ('principal', 'profit_accrued', 'profit_payable', 'profit_paid', 'withdrawable', 'locked_principal', 'package_capital', 'category_allocation', 'bricketx_share', 'commission_payable', 'pending_deposit', 'pending_withdrawal', 'manual_adjustment', 'suspense');

-- CreateEnum
CREATE TYPE "LedgerDirection" AS ENUM ('debit', 'credit');

-- CreateEnum
CREATE TYPE "LedgerSourceType" AS ENUM ('investment', 'payout', 'withdrawal', 'commission', 'distribution', 'manual');

-- CreateEnum
CREATE TYPE "ProfitTargetType" AS ENUM ('package', 'category');

-- CreateEnum
CREATE TYPE "ProfitPeriodStatus" AS ENUM ('draft', 'published');

-- CreateEnum
CREATE TYPE "DistributionStatus" AS ENUM ('pending', 'accrued', 'paid');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('wire_swift', 'local_transfer');

-- CreateEnum
CREATE TYPE "PayoutStatus" AS ENUM ('scheduled', 'pending_approval', 'approved', 'paid', 'failed');

-- CreateEnum
CREATE TYPE "WithdrawalKind" AS ENUM ('profit', 'principal');

-- CreateEnum
CREATE TYPE "WithdrawalStatus" AS ENUM ('pending_approval', 'approved', 'paid', 'rejected');

-- CreateEnum
CREATE TYPE "CommissionStatus" AS ENUM ('accrued', 'pending_approval', 'approved', 'paid', 'clawed_back');

-- CreateEnum
CREATE TYPE "PaymentDirection" AS ENUM ('inbound', 'outbound');

-- CreateEnum
CREATE TYPE "PaymentTransactionStatus" AS ENUM ('pending', 'completed', 'failed');

-- CreateEnum
CREATE TYPE "SettlesType" AS ENUM ('investment', 'payout', 'withdrawal', 'commission');

-- CreateEnum
CREATE TYPE "ReconciliationStatus" AS ENUM ('pending', 'matched', 'mismatched', 'exception', 'resolved');

-- CreateEnum
CREATE TYPE "ApprovalEntityType" AS ENUM ('investment', 'payout', 'withdrawal', 'commission', 'ledger_adjustment', 'kyc', 'asset_verification', 'video_session', 'package_publish');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('pending', 'approved', 'rejected');

-- CreateEnum
CREATE TYPE "EsignTemplateStatus" AS ENUM ('draft', 'active', 'archived');

-- CreateEnum
CREATE TYPE "EsignRoleKey" AS ENUM ('me_now', 'sender', 'investor', 'agent', 'joint', 'custom');

-- CreateEnum
CREATE TYPE "EsignFieldType" AS ENUM ('signature', 'initials', 'date_signed', 'full_name', 'email', 'company', 'title', 'textbox', 'checkbox', 'dropdown', 'radio_group');

-- CreateEnum
CREATE TYPE "EsignEnvelopeStatus" AS ENUM ('pending', 'completed', 'declined');

-- CreateEnum
CREATE TYPE "EsignRecipientStatus" AS ENUM ('pending', 'viewed', 'signed', 'declined');

-- CreateEnum
CREATE TYPE "SignatureType" AS ENUM ('signature', 'initials');

-- CreateEnum
CREATE TYPE "DocumentType" AS ENUM ('agreement', 'certificate', 'statement', 'withdrawal_confirmation', 'audit_certificate');

-- CreateEnum
CREATE TYPE "StatementKind" AS ENUM ('monthly', 'quarterly', 'annual', 'maturity', 'transaction_ledger', 'profit_distribution');

-- CreateEnum
CREATE TYPE "AssetType" AS ENUM ('batch', 'shipment', 'inventory_lot', 'equipment', 'mining_lot', 'real_estate_unit');

-- CreateEnum
CREATE TYPE "VideoTargetType" AS ENUM ('package', 'category', 'asset', 'site');

-- CreateEnum
CREATE TYPE "VideoRequestStatus" AS ENUM ('requested', 'approved', 'rejected', 'rescheduled', 'completed');

-- CreateEnum
CREATE TYPE "VideoParticipantRole" AS ENUM ('investor', 'site_manager', 'ops', 'agent', 'admin');

-- CreateEnum
CREATE TYPE "TicketIssueType" AS ENUM ('kyc', 'payment', 'documents', 'payout', 'withdrawal', 'package_query', 'technical', 'general');

-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('open', 'awaiting_investor', 'awaiting_admin', 'resolved', 'closed');

-- CreateEnum
CREATE TYPE "NotificationChannel" AS ENUM ('email', 'push', 'in_app');

-- CreateEnum
CREATE TYPE "DevicePlatform" AS ENUM ('ios', 'android', 'web');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "password" TEXT NOT NULL,
    "status" "UserStatus" NOT NULL,
    "email_verified" BOOLEAN NOT NULL DEFAULT false,
    "two_factor_enabled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "roles" (
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "permissions" (
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,

    CONSTRAINT "permissions_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "role_permissions" (
    "role_key" TEXT NOT NULL,
    "permission_code" TEXT NOT NULL,

    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("role_key","permission_code")
);

-- CreateTable
CREATE TABLE "user_roles" (
    "user_id" UUID NOT NULL,
    "role_key" TEXT NOT NULL,

    CONSTRAINT "user_roles_pkey" PRIMARY KEY ("user_id","role_key")
);

-- CreateTable
CREATE TABLE "investor_profiles" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "nationality" TEXT NOT NULL,
    "is_premium" BOOLEAN NOT NULL DEFAULT false,
    "premium_reason" TEXT,
    "kyc_status" "KycProfileStatus",
    "risk_level" "RiskLevel",
    "referred_by_agent_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "investor_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_profiles" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "agent_code" TEXT NOT NULL,
    "parent_agent_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "investing_accounts" (
    "id" UUID NOT NULL,
    "investor_id" UUID NOT NULL,
    "type" "InvestingAccountType" NOT NULL,
    "legal_name" TEXT NOT NULL,
    "bank_details" JSONB NOT NULL,

    CONSTRAINT "investing_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "joint_holders" (
    "id" UUID NOT NULL,
    "investing_account_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,

    CONSTRAINT "joint_holders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_profiles" (
    "id" UUID NOT NULL,
    "investor_id" UUID NOT NULL,
    "kyc_type" "KycType",
    "status" "KycProfileStatus" NOT NULL DEFAULT 'draft',
    "current_step" "KycStep",
    "full_legal_name" TEXT,
    "date_of_birth" DATE,
    "nationality" TEXT,
    "country_of_residence" TEXT,
    "country_of_citizenship" TEXT,
    "expected_investment_amount" DECIMAL(18,2),
    "is_pep" BOOLEAN NOT NULL DEFAULT false,
    "pep_details" TEXT,
    "acting_on_behalf" BOOLEAN NOT NULL DEFAULT false,
    "tax_id" TEXT,
    "fatca_crs_submitted" BOOLEAN NOT NULL DEFAULT false,
    "declaration_accepted" BOOLEAN NOT NULL DEFAULT false,
    "declaration_accepted_at" TIMESTAMP(3),
    "heard_about_us" TEXT,
    "risk_score" INTEGER,
    "risk_level" "RiskLevel",
    "last_reviewed_at" TIMESTAMP(3),
    "reviewed_by" UUID,
    "notes" TEXT,
    "submitted_at" TIMESTAMP(3),
    "approved_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kyc_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_individual_details" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "father_or_husband_name" TEXT,
    "residential_address" TEXT,
    "occupation" TEXT,
    "employer_name" TEXT,

    CONSTRAINT "kyc_individual_details_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "company_kyc" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "company_name" TEXT,
    "reg_number" TEXT,
    "jurisdiction" TEXT,
    "incorporation_date" DATE,
    "nature_of_business" TEXT,
    "registered_address" TEXT,
    "tax_id" TEXT,
    "bank_details" JSONB,

    CONSTRAINT "company_kyc_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "company_directors" (
    "id" UUID NOT NULL,
    "company_kyc_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "nationality" TEXT,
    "designation" TEXT,
    "is_authorized_signatory" BOOLEAN NOT NULL DEFAULT false,
    "kyc_document_id" UUID,
    "address_document_id" UUID,

    CONSTRAINT "company_directors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ubo_records" (
    "id" UUID NOT NULL,
    "company_kyc_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "nationality" TEXT,
    "ownership_percentage" DECIMAL(5,2),
    "is_pep" BOOLEAN NOT NULL DEFAULT false,
    "kyc_document_id" UUID,

    CONSTRAINT "ubo_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "beneficial_owners" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "nationality" TEXT,
    "relationship" TEXT,
    "kyc_document_id" UUID,

    CONSTRAINT "beneficial_owners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_documents" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "owner_type" "KycDocOwnerType" NOT NULL,
    "owner_id" UUID NOT NULL,
    "document_type" "KycDocumentType" NOT NULL,
    "category" "KycDocCategory" NOT NULL,
    "file_url" TEXT NOT NULL,
    "status" "KycDocumentStatus" NOT NULL DEFAULT 'pending',
    "rejection_reason" TEXT,
    "uploaded_at" TIMESTAMP(3) NOT NULL,
    "verified_at" TIMESTAMP(3),
    "expiry_date" DATE,
    "notes" TEXT,

    CONSTRAINT "kyc_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_document_rules" (
    "id" UUID NOT NULL,
    "country_code" TEXT NOT NULL,
    "kyc_type" "KycType" NOT NULL,
    "document_type" "KycDocumentType" NOT NULL,
    "is_mandatory" BOOLEAN NOT NULL,
    "min_investment_threshold" DECIMAL(18,2),
    "risk_level" "RiskLevel",
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "kyc_document_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "country_risk_config" (
    "country_code" TEXT NOT NULL,
    "country_name" TEXT NOT NULL,
    "risk_level" "RiskLevel" NOT NULL,
    "requires_video_kyc" BOOLEAN NOT NULL DEFAULT false,
    "requires_second_id" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "country_risk_config_pkey" PRIMARY KEY ("country_code")
);

-- CreateTable
CREATE TABLE "kyc_verifications" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "verification_type" "KycVerificationType" NOT NULL,
    "provider" "KycProvider" NOT NULL,
    "provider_reference" TEXT,
    "result" "KycVerificationResult",
    "match_score" DECIMAL(5,2),
    "selfie_url" TEXT,
    "raw_response" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kyc_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "source_of_funds" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "primary_source" "SourceOfFundsType" NOT NULL,
    "source_of_wealth" TEXT,
    "annual_income" DECIMAL(18,2),
    "currency" TEXT,
    "explanation" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "source_of_funds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "screening_results" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "subject_type" "ScreeningSubjectType" NOT NULL,
    "subject_id" UUID,
    "screening_type" "ScreeningType" NOT NULL,
    "provider" TEXT NOT NULL,
    "result" "ScreeningResultValue" NOT NULL,
    "match_details" JSONB,
    "reviewed_by" UUID,
    "reviewed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "screening_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_reviews" (
    "id" UUID NOT NULL,
    "kyc_profile_id" UUID NOT NULL,
    "reviewer" UUID NOT NULL,
    "decision" "KycDecision" NOT NULL,
    "notes" TEXT,
    "requested_docs" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kyc_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spvs" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "jurisdiction" "Jurisdiction" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "spvs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "categories" (
    "id" UUID NOT NULL,
    "spv_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "payout_cadence" "PayoutCadence" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "display_order" INTEGER,

    CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "packages" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "subtitle" TEXT,
    "status" "PackageStatus" NOT NULL DEFAULT 'draft',
    "roi_min" DECIMAL(5,2),
    "roi_max" DECIMAL(5,2),
    "min_investment" DECIMAL(18,2) NOT NULL,
    "tenure_months" INTEGER,
    "is_dynamic" BOOLEAN NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "package_allocations" (
    "package_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "weight" DECIMAL(5,4) NOT NULL,

    CONSTRAINT "package_allocations_pkey" PRIMARY KEY ("package_id","category_id")
);

-- CreateTable
CREATE TABLE "package_galleries" (
    "id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "category_id" UUID,
    "title" TEXT,
    "display_order" INTEGER,

    CONSTRAINT "package_galleries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "package_media" (
    "id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "gallery_id" UUID,
    "type" "MediaType" NOT NULL,
    "url" TEXT NOT NULL,
    "caption" TEXT,
    "display_order" INTEGER,

    CONSTRAINT "package_media_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "package_key_info" (
    "id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "display_order" INTEGER,

    CONSTRAINT "package_key_info_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "package_resources" (
    "id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "url" TEXT NOT NULL,

    CONSTRAINT "package_resources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "package_documents" (
    "id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "file_url" TEXT NOT NULL,
    "display_order" INTEGER,

    CONSTRAINT "package_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "package_sections" (
    "id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "heading" TEXT,
    "block_type" "BlockType" NOT NULL,
    "content" TEXT,
    "display_order" INTEGER,

    CONSTRAINT "package_sections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "investments" (
    "id" UUID NOT NULL,
    "investor_id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "agent_id" UUID,
    "investing_account_id" UUID,
    "principal" DECIMAL(18,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "payout_frequency" "PayoutFrequency",
    "start_date" DATE,
    "maturity_date" DATE,
    "lock_in_end" DATE,
    "current_value" DECIMAL(18,2),
    "status" "InvestmentStatus" NOT NULL DEFAULT 'draft',
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "investments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "investment_allocations" (
    "investment_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "weight" DECIMAL(5,4) NOT NULL,

    CONSTRAINT "investment_allocations_pkey" PRIMARY KEY ("investment_id","category_id")
);

-- CreateTable
CREATE TABLE "ledger_accounts" (
    "id" UUID NOT NULL,
    "owner_type" "LedgerOwnerType" NOT NULL,
    "owner_id" UUID NOT NULL,
    "account_type" "LedgerAccountType" NOT NULL,
    "currency" TEXT NOT NULL,
    "balance" DECIMAL(18,2) NOT NULL DEFAULT 0,

    CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_transactions" (
    "id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "reference" TEXT,
    "source_type" "LedgerSourceType",
    "source_id" UUID,
    "maker" UUID,
    "checker" UUID,
    "transaction_date" TIMESTAMP(3) NOT NULL,
    "remarks" TEXT,

    CONSTRAINT "ledger_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_postings" (
    "id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "direction" "LedgerDirection" NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,

    CONSTRAINT "ledger_postings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "profit_periods" (
    "id" UUID NOT NULL,
    "target_type" "ProfitTargetType" NOT NULL,
    "target_id" UUID NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "return_rate" DECIMAL(5,2) NOT NULL,
    "status" "ProfitPeriodStatus" NOT NULL DEFAULT 'draft',

    CONSTRAINT "profit_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "distributions" (
    "id" UUID NOT NULL,
    "investment_id" UUID NOT NULL,
    "profit_period_id" UUID,
    "category_id" UUID,
    "gross_amount" DECIMAL(18,2) NOT NULL,
    "investor_share" DECIMAL(18,2) NOT NULL,
    "bricketx_share" DECIMAL(18,2) NOT NULL,
    "status" "DistributionStatus" NOT NULL DEFAULT 'pending',
    "ledger_transaction_id" UUID,

    CONSTRAINT "distributions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payouts" (
    "id" UUID NOT NULL,
    "distribution_id" UUID NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "scheduled_date" DATE,
    "paid_date" DATE,
    "method" "PaymentMethod",
    "status" "PayoutStatus" NOT NULL DEFAULT 'scheduled',
    "ledger_transaction_id" UUID,

    CONSTRAINT "payouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "withdrawals" (
    "id" UUID NOT NULL,
    "investor_id" UUID NOT NULL,
    "investment_id" UUID NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "kind" "WithdrawalKind" NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'pending_approval',
    "requested_date" DATE,
    "approved_date" DATE,
    "ledger_transaction_id" UUID,

    CONSTRAINT "withdrawals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commission_tiers" (
    "id" UUID NOT NULL,
    "min_amount" DECIMAL(18,2) NOT NULL,
    "max_amount" DECIMAL(18,2),
    "rate" DECIMAL(5,2) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "commission_tiers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commissions" (
    "id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "investment_id" UUID NOT NULL,
    "tier_id" UUID,
    "rate" DECIMAL(5,2) NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "status" "CommissionStatus" NOT NULL DEFAULT 'accrued',
    "clawback_reason" TEXT,
    "ledger_transaction_id" UUID,

    CONSTRAINT "commissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_transactions" (
    "id" UUID NOT NULL,
    "direction" "PaymentDirection" NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "internal_ref" TEXT,
    "airwallex_ref" TEXT,
    "amount" DECIMAL(18,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "fees" DECIMAL(18,2),
    "status" "PaymentTransactionStatus" NOT NULL DEFAULT 'pending',
    "settles_type" "SettlesType",
    "settles_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reconciliations" (
    "id" UUID NOT NULL,
    "payment_transaction_id" UUID NOT NULL,
    "status" "ReconciliationStatus" NOT NULL DEFAULT 'pending',
    "notes" TEXT,
    "reconciled_at" TIMESTAMP(3),

    CONSTRAINT "reconciliations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_requests" (
    "id" UUID NOT NULL,
    "entity_type" "ApprovalEntityType" NOT NULL,
    "entity_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "maker" UUID,
    "checker" UUID,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'pending',
    "threshold" DECIMAL(18,2),
    "remarks" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,
    "decided_at" TIMESTAMP(3),

    CONSTRAINT "approval_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "esign_templates" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "display_name" TEXT,
    "base_file_url" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "EsignTemplateStatus" NOT NULL DEFAULT 'draft',

    CONSTRAINT "esign_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "esign_template_roles" (
    "id" UUID NOT NULL,
    "template_id" UUID NOT NULL,
    "role_key" "EsignRoleKey" NOT NULL,
    "label" TEXT,
    "signing_order" INTEGER,
    "required" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "esign_template_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "esign_fields" (
    "id" UUID NOT NULL,
    "template_id" UUID NOT NULL,
    "template_role_id" UUID,
    "type" "EsignFieldType" NOT NULL,
    "page" INTEGER NOT NULL,
    "position" JSONB NOT NULL,
    "required" BOOLEAN NOT NULL DEFAULT true,
    "options" JSONB,

    CONSTRAINT "esign_fields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "esign_envelopes" (
    "id" UUID NOT NULL,
    "template_id" UUID NOT NULL,
    "investment_id" UUID,
    "status" "EsignEnvelopeStatus" NOT NULL DEFAULT 'pending',
    "final_pdf_url" TEXT,
    "document_hash" TEXT,
    "completed_date" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "esign_envelopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "esign_recipients" (
    "id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "role" TEXT,
    "user_id" UUID,
    "email" TEXT,
    "status" "EsignRecipientStatus" NOT NULL DEFAULT 'pending',
    "signing_order" INTEGER,
    "signed_date" TIMESTAMP(3),
    "ip_address" TEXT,

    CONSTRAINT "esign_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "esign_field_values" (
    "id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "field_id" UUID NOT NULL,
    "recipient_id" UUID NOT NULL,
    "value" TEXT,
    "signature_id" UUID,

    CONSTRAINT "esign_field_values_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_signatures" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "type" "SignatureType" NOT NULL,
    "image_url" TEXT NOT NULL,
    "is_default" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_signatures_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "documents" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "type" "DocumentType" NOT NULL,
    "url" TEXT NOT NULL,
    "signed" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "statements" (
    "id" UUID NOT NULL,
    "investor_id" UUID NOT NULL,
    "kind" "StatementKind" NOT NULL,
    "period_start" DATE,
    "period_end" DATE,
    "url" TEXT,
    "generated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "statements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sites" (
    "id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "location" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "sites_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assets" (
    "id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "current_site_id" UUID,
    "asset_code" TEXT NOT NULL,
    "qr_value" TEXT,
    "rfid_tag" TEXT,
    "type" "AssetType" NOT NULL,
    "name" TEXT,
    "status" TEXT,
    "current_location" TEXT,
    "last_verified" TIMESTAMP(3),

    CONSTRAINT "assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "asset_package_links" (
    "asset_id" UUID NOT NULL,
    "package_id" UUID NOT NULL,

    CONSTRAINT "asset_package_links_pkey" PRIMARY KEY ("asset_id","package_id")
);

-- CreateTable
CREATE TABLE "asset_media" (
    "id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "type" TEXT,
    "url" TEXT NOT NULL,
    "approved" BOOLEAN,

    CONSTRAINT "asset_media_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "asset_inspections" (
    "id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "inspection_date" DATE NOT NULL,
    "note" TEXT,
    "inspector" UUID,
    "location" TEXT,

    CONSTRAINT "asset_inspections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "asset_visibilities" (
    "asset_id" UUID NOT NULL,
    "investor_id" UUID NOT NULL,
    "visible_fields" JSONB,

    CONSTRAINT "asset_visibilities_pkey" PRIMARY KEY ("asset_id","investor_id")
);

-- CreateTable
CREATE TABLE "video_requests" (
    "id" UUID NOT NULL,
    "investor_id" UUID NOT NULL,
    "target_type" "VideoTargetType" NOT NULL,
    "target_id" UUID NOT NULL,
    "requested_time" TIMESTAMP(3),
    "questions" TEXT,
    "status" "VideoRequestStatus" NOT NULL DEFAULT 'requested',
    "meeting_link" TEXT,
    "recording_allowed" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "video_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_participants" (
    "id" UUID NOT NULL,
    "video_request_id" UUID NOT NULL,
    "user_id" UUID,
    "name" TEXT,
    "role" "VideoParticipantRole",

    CONSTRAINT "video_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_tickets" (
    "id" UUID NOT NULL,
    "investor_id" UUID NOT NULL,
    "target_type" TEXT,
    "target_id" UUID,
    "issue_type" "TicketIssueType" NOT NULL,
    "subject" TEXT NOT NULL,
    "status" "TicketStatus" NOT NULL DEFAULT 'open',
    "assigned_to" UUID,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_messages" (
    "id" UUID NOT NULL,
    "ticket_id" UUID NOT NULL,
    "sender" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "attachments" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "payload" JSONB,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "platform" "DevicePlatform" NOT NULL,

    CONSTRAINT "device_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_rules" (
    "id" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "channels" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "notification_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "actor" UUID,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entity_id" UUID,
    "details" TEXT,
    "ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "investor_profiles_user_id_key" ON "investor_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_profiles_user_id_key" ON "agent_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_profiles_agent_code_key" ON "agent_profiles"("agent_code");

-- CreateIndex
CREATE UNIQUE INDEX "kyc_profiles_investor_id_key" ON "kyc_profiles"("investor_id");

-- CreateIndex
CREATE UNIQUE INDEX "kyc_individual_details_kyc_profile_id_key" ON "kyc_individual_details"("kyc_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "company_kyc_kyc_profile_id_key" ON "company_kyc"("kyc_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "source_of_funds_kyc_profile_id_key" ON "source_of_funds"("kyc_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "reconciliations_payment_transaction_id_key" ON "reconciliations"("payment_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "assets_asset_code_key" ON "assets"("asset_code");

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_key_fkey" FOREIGN KEY ("role_key") REFERENCES "roles"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_permission_code_fkey" FOREIGN KEY ("permission_code") REFERENCES "permissions"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_key_fkey" FOREIGN KEY ("role_key") REFERENCES "roles"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investor_profiles" ADD CONSTRAINT "investor_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investor_profiles" ADD CONSTRAINT "investor_profiles_referred_by_agent_id_fkey" FOREIGN KEY ("referred_by_agent_id") REFERENCES "agent_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_parent_agent_id_fkey" FOREIGN KEY ("parent_agent_id") REFERENCES "agent_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investing_accounts" ADD CONSTRAINT "investing_accounts_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "joint_holders" ADD CONSTRAINT "joint_holders_investing_account_id_fkey" FOREIGN KEY ("investing_account_id") REFERENCES "investing_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_profiles" ADD CONSTRAINT "kyc_profiles_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_individual_details" ADD CONSTRAINT "kyc_individual_details_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "company_kyc" ADD CONSTRAINT "company_kyc_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "company_directors" ADD CONSTRAINT "company_directors_company_kyc_id_fkey" FOREIGN KEY ("company_kyc_id") REFERENCES "company_kyc"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "company_directors" ADD CONSTRAINT "company_directors_kyc_document_id_fkey" FOREIGN KEY ("kyc_document_id") REFERENCES "kyc_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "company_directors" ADD CONSTRAINT "company_directors_address_document_id_fkey" FOREIGN KEY ("address_document_id") REFERENCES "kyc_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ubo_records" ADD CONSTRAINT "ubo_records_company_kyc_id_fkey" FOREIGN KEY ("company_kyc_id") REFERENCES "company_kyc"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ubo_records" ADD CONSTRAINT "ubo_records_kyc_document_id_fkey" FOREIGN KEY ("kyc_document_id") REFERENCES "kyc_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "beneficial_owners" ADD CONSTRAINT "beneficial_owners_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "beneficial_owners" ADD CONSTRAINT "beneficial_owners_kyc_document_id_fkey" FOREIGN KEY ("kyc_document_id") REFERENCES "kyc_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_documents" ADD CONSTRAINT "kyc_documents_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_verifications" ADD CONSTRAINT "kyc_verifications_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_of_funds" ADD CONSTRAINT "source_of_funds_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "screening_results" ADD CONSTRAINT "screening_results_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_reviews" ADD CONSTRAINT "kyc_reviews_kyc_profile_id_fkey" FOREIGN KEY ("kyc_profile_id") REFERENCES "kyc_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "categories" ADD CONSTRAINT "categories_spv_id_fkey" FOREIGN KEY ("spv_id") REFERENCES "spvs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_allocations" ADD CONSTRAINT "package_allocations_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_allocations" ADD CONSTRAINT "package_allocations_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_galleries" ADD CONSTRAINT "package_galleries_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_galleries" ADD CONSTRAINT "package_galleries_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_media" ADD CONSTRAINT "package_media_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_media" ADD CONSTRAINT "package_media_gallery_id_fkey" FOREIGN KEY ("gallery_id") REFERENCES "package_galleries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_key_info" ADD CONSTRAINT "package_key_info_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_resources" ADD CONSTRAINT "package_resources_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_documents" ADD CONSTRAINT "package_documents_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_sections" ADD CONSTRAINT "package_sections_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investments" ADD CONSTRAINT "investments_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investments" ADD CONSTRAINT "investments_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investments" ADD CONSTRAINT "investments_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investments" ADD CONSTRAINT "investments_investing_account_id_fkey" FOREIGN KEY ("investing_account_id") REFERENCES "investing_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investment_allocations" ADD CONSTRAINT "investment_allocations_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investment_allocations" ADD CONSTRAINT "investment_allocations_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_postings" ADD CONSTRAINT "ledger_postings_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_postings" ADD CONSTRAINT "ledger_postings_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "distributions" ADD CONSTRAINT "distributions_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "distributions" ADD CONSTRAINT "distributions_profit_period_id_fkey" FOREIGN KEY ("profit_period_id") REFERENCES "profit_periods"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "distributions" ADD CONSTRAINT "distributions_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "distributions" ADD CONSTRAINT "distributions_ledger_transaction_id_fkey" FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_distribution_id_fkey" FOREIGN KEY ("distribution_id") REFERENCES "distributions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_ledger_transaction_id_fkey" FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_ledger_transaction_id_fkey" FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_tier_id_fkey" FOREIGN KEY ("tier_id") REFERENCES "commission_tiers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_ledger_transaction_id_fkey" FOREIGN KEY ("ledger_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reconciliations" ADD CONSTRAINT "reconciliations_payment_transaction_id_fkey" FOREIGN KEY ("payment_transaction_id") REFERENCES "payment_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_template_roles" ADD CONSTRAINT "esign_template_roles_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "esign_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_fields" ADD CONSTRAINT "esign_fields_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "esign_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_fields" ADD CONSTRAINT "esign_fields_template_role_id_fkey" FOREIGN KEY ("template_role_id") REFERENCES "esign_template_roles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_envelopes" ADD CONSTRAINT "esign_envelopes_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "esign_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_envelopes" ADD CONSTRAINT "esign_envelopes_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_recipients" ADD CONSTRAINT "esign_recipients_envelope_id_fkey" FOREIGN KEY ("envelope_id") REFERENCES "esign_envelopes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_recipients" ADD CONSTRAINT "esign_recipients_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_field_values" ADD CONSTRAINT "esign_field_values_envelope_id_fkey" FOREIGN KEY ("envelope_id") REFERENCES "esign_envelopes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_field_values" ADD CONSTRAINT "esign_field_values_field_id_fkey" FOREIGN KEY ("field_id") REFERENCES "esign_fields"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_field_values" ADD CONSTRAINT "esign_field_values_recipient_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "esign_recipients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "esign_field_values" ADD CONSTRAINT "esign_field_values_signature_id_fkey" FOREIGN KEY ("signature_id") REFERENCES "user_signatures"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_signatures" ADD CONSTRAINT "user_signatures_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "statements" ADD CONSTRAINT "statements_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sites" ADD CONSTRAINT "sites_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assets" ADD CONSTRAINT "assets_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assets" ADD CONSTRAINT "assets_current_site_id_fkey" FOREIGN KEY ("current_site_id") REFERENCES "sites"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_package_links" ADD CONSTRAINT "asset_package_links_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_package_links" ADD CONSTRAINT "asset_package_links_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_media" ADD CONSTRAINT "asset_media_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_inspections" ADD CONSTRAINT "asset_inspections_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_visibilities" ADD CONSTRAINT "asset_visibilities_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_visibilities" ADD CONSTRAINT "asset_visibilities_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "video_requests" ADD CONSTRAINT "video_requests_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "video_participants" ADD CONSTRAINT "video_participants_video_request_id_fkey" FOREIGN KEY ("video_request_id") REFERENCES "video_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "video_participants" ADD CONSTRAINT "video_participants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_investor_id_fkey" FOREIGN KEY ("investor_id") REFERENCES "investor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_messages" ADD CONSTRAINT "ticket_messages_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_tokens" ADD CONSTRAINT "device_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
