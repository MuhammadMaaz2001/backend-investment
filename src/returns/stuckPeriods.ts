import { alertNewRecords } from "../payments/stuckRecords";
import { STUCK_PROFIT_PERIOD_AGE_MS } from "../config/constants";
import { findPeriodsAwaitingAccrual } from "./accrual";

// The backstop's alert: a published profit period whose accrual has not finished after the grace period is a
// record that did not finish, so the payments admins are told once per period (the shared, de-duplicated
// alert of payments/stuckRecords.ts). The accrual job itself retries and a sweep re-queues; this only makes a
// period that stays stuck visible. Reads only.
export async function runStuckPeriodCheck(now: Date = new Date()): Promise<{ found: number; newlyAlerted: number }> {
  const stuck = await findPeriodsAwaitingAccrual(STUCK_PROFIT_PERIOD_AGE_MS);
  if (stuck.length === 0) return { found: 0, newlyAlerted: 0 };
  const newlyAlerted = await alertNewRecords(
    stuck.map((p) => ({ kind: "profit_period_unfinished", recordId: p.id })),
    { profit_period_unfinished: "payments.stuck_profit_period" },
    now,
  );
  return { found: stuck.length, newlyAlerted };
}
