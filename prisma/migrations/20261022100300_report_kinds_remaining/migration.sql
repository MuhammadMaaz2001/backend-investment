-- Slice 7.6: the eight remaining report kinds.
-- (Alone in its file: Postgres cannot use a new enum value in the transaction that adds it.)
ALTER TYPE "ReportKind" ADD VALUE IF NOT EXISTS 'withdrawal';
ALTER TYPE "ReportKind" ADD VALUE IF NOT EXISTS 'investor';
ALTER TYPE "ReportKind" ADD VALUE IF NOT EXISTS 'kyc_compliance';
ALTER TYPE "ReportKind" ADD VALUE IF NOT EXISTS 'agent_performance';
ALTER TYPE "ReportKind" ADD VALUE IF NOT EXISTS 'ledger_export';
ALTER TYPE "ReportKind" ADD VALUE IF NOT EXISTS 'audit_log_export';
ALTER TYPE "ReportKind" ADD VALUE IF NOT EXISTS 'package_performance';
ALTER TYPE "ReportKind" ADD VALUE IF NOT EXISTS 'category_allocation';
