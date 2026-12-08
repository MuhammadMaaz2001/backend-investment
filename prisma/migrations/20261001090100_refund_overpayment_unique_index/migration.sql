-- At most one active refund per investment's overpayment, the same guard the other two sources have.
-- "Active" is anything except rejected or cancelled. An investment is funded once, so it has at most
-- one overpayment; this is what turns a double-click, or two admins raising it at once, into a
-- refusal rather than two transfers. It does not depend on the deposit's reconciliation row, which a
-- deposit recorded by the dev simulator does not have.
CREATE UNIQUE INDEX "refunds_one_active_per_overpayment"
  ON "refunds"("investment_id")
  WHERE "source" = 'overpayment' AND "investment_id" IS NOT NULL AND "status" NOT IN ('rejected', 'cancelled');
