-- A maker can take their own pending approval request back (status "withdrawn", never shown as a
-- rejection), and an admin can take a matched deposit back off its investment, which leaves the
-- reconciliation with its own reason. Each must stay its own statement and nothing in this file
-- may use the new values (Postgres restriction on ALTER TYPE ... ADD VALUE).
ALTER TYPE "ApprovalStatus" ADD VALUE 'withdrawn';
ALTER TYPE "ReconciliationUnmatchedReason" ADD VALUE 'unmatched_by_admin';
