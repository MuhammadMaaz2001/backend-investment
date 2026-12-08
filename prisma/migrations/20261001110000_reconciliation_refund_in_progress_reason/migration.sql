-- Slice 3/4 gap-closing work: a deposit that would top up a funding_shortfall investment, but
-- that investment already has a whole-payment refund in progress, must not be applied as a
-- top-up (see CLAUDE.md's shortfall-top-up entry and payments/service.ts's classifyAndMatch).
--
-- Must be its own statement, not combined with anything that USES the new value in the same
-- migration file (Postgres restriction on ALTER TYPE ... ADD VALUE), same as this project's
-- existing precedent (20260925150000_add_maker_checker_approvals's 'refund' value).
ALTER TYPE "ReconciliationUnmatchedReason" ADD VALUE 'refund_in_progress';
