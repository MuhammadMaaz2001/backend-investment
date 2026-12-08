import { z } from "zod";
import { BRAND } from "../config/brand";

// Response shapes for GET /admin/dashboard (dashboard/adminService.ts).

const ledgerFigureSource = z.object({
  ledgerAccountType: z.string().meta({ description: "The ledger account type the figure is the balance of." }),
  ownerType: z.string().meta({ description: "Whose accounts of that type are added up: investor, category or platform." }),
  measure: z.string(),
  accountCount: z.number().int().meta({ description: "How many ledger accounts are added up." }),
});

const ledgerFigure = z.object({
  amount: z.string().meta({ description: "USD to two decimal places." }),
  source: ledgerFigureSource,
});

export const workQueueItemEntity = z
  .object({
    key: z.string().meta({ description: "Stable name of the item (kyc_awaiting_review, approvals_pending_decision, deposits_needing_review, funding_shortfalls, awaiting_funds_over_threshold, payments_declared_not_received, manual_payments_to_record, manual_records_awaiting_confirmation, refunds_needing_attention, stuck_records, reverse_reconciliation_open, active_investments_bank_not_validated, profit_periods_due, maturing_notice_not_sent, matured_awaiting_settlement, maturity_requests_awaiting_plan, reinvestments_ready_to_fund, early_exits_awaiting_decision, withdrawals_needing_attention, statement_batches_awaiting_approval)." }),
    title: z.string(),
    description: z.string(),
    count: z.number().int().meta({ description: "Always the number of rows (`total`) the link below returns." }),
    link: z.object({
      method: z.literal("GET"),
      path: z.string(),
      query: z.record(z.string(), z.string()).meta({ description: "Query parameters to send; the list they produce is exactly what `count` counts." }),
    }),
    breakdown: z.record(z.string(), z.number().int()).optional().meta({ description: "For stuck_records and reverse_reconciliation_open: the count by kind." }),
  })
  .meta({ id: "WorkQueueItem" });

export const aumEntity = z
  .object({
    currency: z.literal("USD"),
    capitalLocked: ledgerFigure.meta({ description: "Sum of every investor's locked_principal account balance: principal locked in for investors whose investments are active." }),
    capitalDeployed: ledgerFigure.meta({ description: "Sum of every category's category_allocation account balance: capital placed into the verticals." }),
    identity: z
      .object({
        left: z.object({ capitalDeployed: z.string(), payoutAdvance: z.string() }),
        right: z.object({ capitalLocked: z.string(), profitAccrued: z.string(), profitPayable: z.string(), profitBuffer: z.string(), bricketxShare: z.string(), bricketxFunding: z.string(), withdrawable: z.string(), pendingWithdrawal: z.string(), commissionPayable: z.string() }),
      })
      .meta({ description: "The identity `reconciled` tests, term by term: capitalDeployed + payoutAdvance (left) = capitalLocked + profitAccrued + profitPayable + profitBuffer + bricketxShare + bricketxFunding + withdrawable + pendingWithdrawal + commissionPayable (right), each the sum of the named ledger accounts." }),
    reconciled: z.boolean().meta({ description: `Whether the identity holds: deployed capital (the pool) plus ${BRAND.company}'s outstanding advances equals locked principal plus what investors and ${BRAND.company} are owed from the pool (accrued and payable profit, buffer, ${BRAND.company}'s share and its own funding). It held at activation and every posting preserves it; false means a posting broke it.` }),
    difference: z.string().meta({ description: "Left side of the identity minus the right side; 0.00 when reconciled." }),
    byCategory: z.array(z.object({ categoryId: z.string().uuid(), name: z.string(), amount: z.string(), ledgerAccountId: z.string().uuid().meta({ description: "The category_allocation account this is the balance of." }) })),
    byPackage: z
      .array(z.object({ packageId: z.string().uuid(), name: z.string(), amount: z.string() }))
      .meta({ description: "The locked_principal postings made by transactions whose source is an investment, grouped by that investment's package: net credits. With `unattributed` they add up to capitalLocked." }),
    unattributed: z.string().meta({ description: "Locked principal whose postings do not come from an investment (so no package); 0.00 normally." }),
    moneyInSuspense: ledgerFigure.extend({ ledgerAccountId: z.string().uuid().nullable() }).meta({ description: "The platform's suspense account balance: money received and held aside, matched to no investor." }),
    activeInvestors: z.number().int().meta({ description: "Investors with at least one active investment." }),
    activeInvestments: z.number().int(),
  })
  .meta({ id: "Aum" });

export const adminDashboardResponseSchema = z.object({
  generatedAt: z.string(),
  workQueue: z.array(workQueueItemEntity).meta({ description: "Only the items the viewer's roles can act on, in the order to show them." }),
  aum: aumEntity.nullable().meta({ description: "Null for a viewer whose roles do not cover the ledger (compliance_admin)." }),
});
