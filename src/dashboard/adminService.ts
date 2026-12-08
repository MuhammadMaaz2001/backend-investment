import { prisma } from "../lib/prisma";
import { AWAITING_FUNDS_ALERT_DAYS, MATURITY_ALERT_DAYS, PAYMENTS_ADMIN_ROLES, STATEMENT_BATCH_APPROVER_ROLES } from "../config/constants";
import { env } from "../config/env";
import { manualQueueWhere } from "../payments/manualQueue";
import { countMaturity } from "../maturity/adminService";
import { countWithdrawalsNeedingAttention } from "../withdrawals/service";
import { countRequests } from "../maturity/reinvestment";
import { countEarlyExitsAwaitingDecision } from "../maturity/earlyExit";
import { COMPLIANCE_ROLES, countCasesAwaitingReview } from "../kyc/adminService";
import { countPendingApprovalsFor } from "../approvals/service";
import { countInvestmentsAdmin } from "../investments/adminService";
import { countRefundsNeedingAttention } from "../refunds/service";
import { reconciliationListWhere } from "../payments/service";
import { findStuckPaymentRecords } from "../payments/stuckRecords";
import { computeAum, type AumReport } from "./aum";
import { countApprovedUnsentLines, countBatchesPendingApproval, countHeldLines, countLinesNeedingAttention, countWaitingInvestments } from "../payouts/reads";
import { isPayoutSendingPaused } from "../payouts/settings";
import { countBatches } from "../statements/adminReads";
import { countPeriodsDue } from "../returns/periodsDue";
import { BRAND } from "../config/brand";

/**
 * The admin dashboard: what needs doing first, then what the platform holds. One read, shaped to the
 * viewer - each work-queue item appears only for a role that can act on what it links to, so a compliance
 * admin sees KYC and a finance admin sees payments, and nobody sees a count they cannot open.
 *
 * Every count is the length of the list its `link` points at, built from the same filter that list uses
 * (the services own those filters; nothing here re-implements one), so the number on the dashboard and the
 * number of rows after clicking through cannot disagree. Counts are for the whole platform, not the viewer's
 * own work, except approvals, which are exactly what the Approval Center lists for this viewer.
 * Read-only: nothing here writes anything.
 */

export interface WorkQueueItem {
  key: string;
  title: string;
  /** One plain sentence on what the count is. */
  description: string;
  count: number;
  /** The list that shows exactly these rows. */
  link: { method: "GET"; path: string; query: Record<string, string> };
  /** Where the count has parts worth showing apart (the stuck records by kind, the findings by kind). */
  breakdown?: Record<string, number>;
}

export interface AdminDashboard {
  generatedAt: string;
  workQueue: WorkQueueItem[];
  /** Null for a viewer whose roles do not cover the ledger (compliance admin). */
  aum: AumReport | null;
}

const holdsAny = (roles: string[], wanted: readonly string[]) => roles.some((r) => wanted.includes(r));

const item = (i: WorkQueueItem): WorkQueueItem => i;

async function reverseFindingBreakdown(): Promise<{ total: number; byKind: Record<string, number> }> {
  const rows = await prisma.reverseReconciliationFinding.groupBy({ by: ["kind"], where: { resolvedAt: null }, _count: { _all: true } });
  const byKind: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    byKind[row.kind] = row._count._all;
    total += row._count._all;
  }
  return { total, byKind };
}

export async function getAdminDashboard(userId: string, roles: string[], now: Date = new Date()): Promise<AdminDashboard> {
  const compliance = holdsAny(roles, COMPLIANCE_ROLES);
  const payments = holdsAny(roles, PAYMENTS_ADMIN_ROLES);

  const [kycAwaiting, approvalsPending] = await Promise.all([
    compliance ? countCasesAwaitingReview() : Promise.resolve(null),
    countPendingApprovalsFor(userId, roles),
  ]);

  const queue: WorkQueueItem[] = [];
  if (compliance && kycAwaiting !== null) {
    queue.push(
      item({
        key: "kyc_awaiting_review",
        title: "KYC and KYB cases awaiting review",
        description: "Cases an investor has submitted that are waiting for a compliance decision, or are being reviewed now.",
        count: kycAwaiting,
        link: { method: "GET", path: "/admin/compliance/queue", query: { awaitingReview: "true" } },
      }),
    );
  }
  queue.push(
    item({
      key: "approvals_pending_decision",
      title: "Approvals waiting for your decision",
      description: "Requests you are allowed to approve or reject right now, the same list as the Approval Center's first tab.",
      count: approvalsPending,
      link: { method: "GET", path: "/admin/approvals", query: {} },
    }),
  );

  let aum: AumReport | null = null;
  if (payments) {
    const [unmatched, shortfalls, waiting, declared, refunds, stuck, findings, bankNotValidated, report, payoutBatches, payoutsHeld, payoutsAttention, payoutsWaiting, sendingPaused, payoutsUnsent, maturingNoNotice, maturedAwaiting, withdrawalsAttention, requestsAwaiting, reinvestmentsReady, earlyExitsAwaiting, unassignedPooled, periodsDue] = await Promise.all([
      prisma.reconciliation.count({ where: reconciliationListWhere({ needsReview: "true" }) }),
      countInvestmentsAdmin({ status: "funding_shortfall" }, now),
      countInvestmentsAdmin({ status: "pending_funding", waitingOverDays: AWAITING_FUNDS_ALERT_DAYS }, now),
      countInvestmentsAdmin({ paymentDeclared: "true" }, now),
      countRefundsNeedingAttention(),
      findStuckPaymentRecords(now),
      reverseFindingBreakdown(),
      countInvestmentsAdmin({ status: "active", bankNotValidated: "true" }, now),
      computeAum(),
      countBatchesPendingApproval(),
      countHeldLines(),
      countLinesNeedingAttention(),
      countWaitingInvestments(),
      isPayoutSendingPaused(),
      countApprovedUnsentLines(),
      countMaturity({ state: "upcoming", withinDays: MATURITY_ALERT_DAYS, noticeSent: "false" }, now),
      countMaturity({ state: "awaiting_settlement" }, now),
      countWithdrawalsNeedingAttention(),
      countRequests("awaiting_plan"),
      countRequests("ready_to_fund"),
      countEarlyExitsAwaitingDecision(),
      countInvestmentsAdmin({ pool: "unassigned" }, now),
      countPeriodsDue(),
    ]);
    aum = report;

    queue.push(
      item({
        key: "deposits_needing_review",
        title: "Deposits needing review",
        description: "Money that arrived and could not be matched to an investment. It is held aside until someone places it or sends it back.",
        count: unmatched,
        link: { method: "GET", path: "/admin/payments/reconciliations", query: { needsReview: "true" } },
      }),
      item({
        key: "funding_shortfalls",
        title: "Funding shortfalls",
        description: `Investments whose payment arrived short by more than ${BRAND.company} absorbs, waiting for a top-up or a refund.`,
        count: shortfalls,
        link: { method: "GET", path: "/admin/investments", query: { status: "funding_shortfall" } },
      }),
      item({
        key: "awaiting_funds_over_threshold",
        title: `Awaiting funds for more than ${AWAITING_FUNDS_ALERT_DAYS} days`,
        description: `Signed investments still waiting for their payment more than ${AWAITING_FUNDS_ALERT_DAYS} days after signing.`,
        count: waiting,
        link: { method: "GET", path: "/admin/investments", query: { status: "pending_funding", waitingOverDays: String(AWAITING_FUNDS_ALERT_DAYS), sort: "daysWaiting" } },
      }),
      item({
        key: "pooled_investments_unassigned",
        title: "Pooled investments waiting for a pool",
        description: "Investments whose investor accepted pooling because they are under the package minimum. Each needs to be put in a pool with others of the same package, or refunded.",
        count: unassignedPooled,
        link: { method: "GET", path: "/admin/investments", query: { pool: "unassigned" } },
      }),
      item({
        key: "payments_declared_not_received",
        title: "Payments declared sent but not received",
        description: "Investors who say their money is on its way and it has not arrived.",
        count: declared,
        link: { method: "GET", path: "/admin/investments", query: { paymentDeclared: "true" } },
      }),
      item({
        key: "refunds_needing_attention",
        title: "Refunds failed or returned",
        description: "Refunds that did not go through, or that the bank sent back and nobody has raised again.",
        count: refunds,
        link: { method: "GET", path: "/admin/refunds", query: { needsAttention: "true" } },
      }),
      item({
        key: "stuck_records",
        title: "Stuck payment records",
        description: "Payment notifications or records that did not finish processing. None is expected.",
        count: stuck.counts.total,
        link: { method: "GET", path: "/admin/payments/stuck-records", query: {} },
        breakdown: {
          webhookEvents: stuck.counts.webhookEvents,
          paymentsWithoutReconciliation: stuck.counts.paymentsWithoutReconciliation,
          appliedWithoutPosting: stuck.counts.appliedWithoutPosting,
          unmatchedWithoutHold: stuck.counts.unmatchedWithoutHold,
          reversalsBeforeDeposit: stuck.counts.reversalsBeforeDeposit,
        },
      }),
      item({
        key: "reverse_reconciliation_open",
        title: "Open differences with Airwallex",
        description: "Places where our records and the bank's disagree, found by the daily comparison and not yet resolved.",
        count: findings.total,
        link: { method: "GET", path: "/admin/payments/reverse-reconciliation", query: { status: "open" } },
        breakdown: findings.byKind,
      }),
      item({
        key: "active_investments_bank_not_validated",
        title: "Active investments without validated bank details",
        description: "Live investments whose investor has no payout account the bank has accepted, so their payouts would be held.",
        count: bankNotValidated,
        link: { method: "GET", path: "/admin/investments", query: { status: "active", bankNotValidated: "true" } },
      }),
      item({
        key: "payout_batches_awaiting_approval",
        title: "Payout batches awaiting approval",
        description: "Batches of investor payouts that have been raised and are waiting for an admin or the super admin to approve them.",
        count: payoutBatches,
        link: { method: "GET", path: "/admin/payouts/batches", query: { status: "pending_approval" } },
      }),
      item({
        key: "payout_lines_held",
        title: "Payouts being held",
        description: "Payouts that will not be sent for now: bank details missing or not accepted, an investor on hold, or a hold someone placed. Each says why.",
        count: payoutsHeld,
        link: { method: "GET", path: "/admin/payouts", query: { status: "held" } },
      }),
      item({
        key: "payouts_failed_or_returned",
        title: "Payouts failed or returned",
        description: "Payouts whose transfer failed and need a person to retry them, and payouts the bank sent back that nobody has released.",
        count: payoutsAttention,
        link: { method: "GET", path: "/admin/payouts", query: { needsAttention: "true" } },
      }),
      item({
        key: "investments_waiting_for_profit_period",
        title: "Investments waiting for a profit period",
        description: "Investments whose payout is due but cannot be built because no published profit period covers all of its days. The list groups them by package.",
        count: payoutsWaiting,
        link: { method: "GET", path: "/admin/payouts/waiting", query: { reason: "waiting_for_period" } },
      }),
      item({
        key: "profit_periods_due",
        title: "Profit periods due",
        description: "Packages with a quarter that has ended and no profit period entered for it yet. Each needs a period drafted and sent for approval.",
        count: periodsDue,
        link: { method: "GET", path: "/admin/profit-periods/due", query: {} },
      }),
      item({
        key: "maturing_notice_not_sent",
        title: `Maturing within ${MATURITY_ALERT_DAYS} days, investor not yet told`,
        description: "Investments that reach their maturity date soon and whose investor has not been sent a maturity notice.",
        count: maturingNoNotice,
        link: { method: "GET", path: "/admin/maturity/investments", query: { state: "upcoming", withinDays: String(MATURITY_ALERT_DAYS), noticeSent: "false" } },
      }),
      item({
        key: "matured_awaiting_settlement",
        title: "Matured investments awaiting settlement",
        description: "Investments that have reached their maturity date and whose principal has not been settled yet.",
        count: maturedAwaiting,
        link: { method: "GET", path: "/admin/maturity/investments", query: { state: "awaiting_settlement" } },
      }),
      item({
        key: "maturity_requests_awaiting_plan",
        title: "Investor requests at maturity awaiting you",
        description: "Investors who have said whether they want to withdraw or reinvest a maturing investment, and are waiting to hear from an administrator.",
        count: requestsAwaiting,
        link: { method: "GET", path: "/admin/maturity/requests", query: { state: "awaiting_plan" } },
      }),
      item({
        key: "reinvestments_ready_to_fund",
        title: "Reinvestments signed and ready to activate",
        description: "Reinvestments whose new agreement the investor has signed, waiting for an administrator to raise their activation.",
        count: reinvestmentsReady,
        link: { method: "GET", path: "/admin/maturity/requests", query: { state: "ready_to_fund" } },
      }),
      item({
        key: "early_exits_awaiting_decision",
        title: "Early exit requests awaiting a decision",
        description: "Investors who have asked in writing to exit an investment early, waiting for the company to approve, reject, defer or attach conditions.",
        count: earlyExitsAwaiting,
        link: { method: "GET", path: "/admin/early-exits", query: { status: "awaiting_decision" } },
      }),
      item({
        key: "withdrawals_needing_attention",
        title: "Withdrawals failed or held",
        description: "Withdrawals of an investor's principal that did not go through, or are held, and need a person to retry, release or cancel them.",
        count: withdrawalsAttention,
        link: { method: "GET", path: "/admin/withdrawals", query: { needsAttention: "true" } },
      }),
      item({
        key: "manual_payments_to_record",
        title: "Payments to record as paid by hand",
        description: "Approved payments set to be paid outside the system that nobody has recorded as paid yet.",
        count: await prisma.paymentTransaction.count({ where: manualQueueWhere({ state: "to_record" }) }),
        link: { method: "GET", path: "/admin/payments/manual-queue", query: { state: "to_record" } },
      }),
      item({
        key: "manual_records_awaiting_confirmation",
        title: "Manual payment records awaiting confirmation",
        description: "Payments recorded as paid by hand that wait for a second administrator to confirm them.",
        count: await prisma.paymentTransaction.count({ where: manualQueueWhere({ state: "awaiting_confirmation" }) }),
        link: { method: "GET", path: "/admin/payments/manual-queue", query: { state: "awaiting_confirmation" } },
      }),
      // The switch stops only the automatic sender: with no Airwallex there is nothing for it to stop.
      ...(sendingPaused && env.AIRWALLEX_CONNECTED
        ? [
            item({
              key: "payout_sending_paused",
              title: "Sending payouts is switched off",
              description: "Approved payouts are waiting and nothing is being sent to the bank until the super admin switches sending on. The count is approved payouts not yet sent.",
              count: payoutsUnsent,
              link: { method: "GET" as const, path: "/admin/payouts", query: { status: "approved" } },
            }),
          ]
        : []),
    );
  }

  // Monthly statement batches waiting for their one approval: only for the roles that approve them (admin, super admin).
  if (holdsAny(roles, STATEMENT_BATCH_APPROVER_ROLES)) {
    queue.push(
      item({
        key: "statement_batches_awaiting_approval",
        title: "Statement batches awaiting approval",
        description: "Monthly statements that have been prepared and are waiting for an admin or the super admin to approve them before investors can see them.",
        count: await countBatches({ status: "pending_approval" }),
        link: { method: "GET", path: "/admin/statement-batches", query: { status: "pending_approval" } },
      }),
    );
  }

  return { generatedAt: now.toISOString(), workQueue: queue, aum };
}
