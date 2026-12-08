-- Slice 3, 6.8 "Maker-checker approval framework" — see CLAUDE.md's approvals entry for the
-- full design writeup.
--
-- Written by hand (not `prisma migrate dev`'s default diff) — same non-interactive-environment
-- reason as every other migration in this project's history.
--
-- Purely additive: approval_requests has 0 rows in dev today (confirmed before writing this —
-- nothing has ever raised one, since the framework didn't exist), so the new NOT NULL
-- approver_roles column can default to an empty array with no backfill concern.

-- 1. Schema gap MoneyFlow §6.8a flagged ("no refund value today... confirm before applying") —
--    confirmed and applied. Must be its own statement, not combined with anything that USES the
--    new value in the same migration file (Postgres restriction on ALTER TYPE ... ADD VALUE),
--    same as the existing EsignRoleKey/ScreeningSubjectType precedents in this project's history.
ALTER TYPE "ApprovalEntityType" ADD VALUE 'refund';

-- 2. Per-decision audit trail — what makes requiredApprovals > 1 possible (the count of
--    decision='approved' rows against a request is compared to its requiredApprovals), and
--    self-contained evidence for a disputed decision (who, when, from what IP), independent of
--    approval_requests' own denormalized checker/decided_at summary fields.
CREATE TYPE "ApprovalDecisionType" AS ENUM ('approved', 'rejected');

CREATE TABLE "approval_decisions" (
  "id" UUID NOT NULL,
  "approval_request_id" UUID NOT NULL,
  "decided_by" UUID NOT NULL,
  "decision" "ApprovalDecisionType" NOT NULL,
  "remarks" TEXT,
  "ip" VARCHAR(64),
  "user_agent" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "approval_decisions_pkey" PRIMARY KEY ("id")
);

-- No one can decide on the same request twice — a DB-level backstop (in addition to the
-- service's own pre-check) against a double-click or a retry double-counting toward
-- requiredApprovals.
CREATE UNIQUE INDEX "approval_decisions_approval_request_id_decided_by_key"
  ON "approval_decisions"("approval_request_id", "decided_by");

CREATE INDEX "approval_decisions_approval_request_id_idx"
  ON "approval_decisions"("approval_request_id");

ALTER TABLE "approval_decisions"
  ADD CONSTRAINT "approval_decisions_approval_request_id_fkey"
  FOREIGN KEY ("approval_request_id") REFERENCES "approval_requests"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. Widen approval_requests itself — payload for execute()'s extra parameters,
--    requestedAmount/requiredApprovals/approverRoles resolved once at raise time from the
--    action definition's base/threshold rule (see approvals/registry.ts), raisedIp/
--    raisedUserAgent for the maker's own audit trail (mirrors what approval_decisions already
--    captures per decider), stateFingerprint for the staleness guard, executedAt to distinguish
--    "approved" (terminal) from "executed" (ran exactly once, same moment for this framework,
--    but kept as its own column for clarity/future-proofing).
ALTER TABLE "approval_requests"
  ADD COLUMN "payload" JSONB,
  ADD COLUMN "requested_amount" DECIMAL(18,2),
  ADD COLUMN "required_approvals" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "approver_roles" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "raised_ip" VARCHAR(64),
  ADD COLUMN "raised_user_agent" TEXT,
  ADD COLUMN "state_fingerprint" TEXT,
  ADD COLUMN "executed_at" TIMESTAMP(3);

CREATE INDEX "approval_requests_status_idx" ON "approval_requests"("status");
CREATE INDEX "approval_requests_entity_type_idx" ON "approval_requests"("entity_type");
