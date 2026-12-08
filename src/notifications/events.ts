// Every notification event the system can raise. WHO receives each one and on WHICH channel is decided in one place,
// notifications/rules.ts (a table the compiler checks is complete for every key below).
//
// Adding an event means: add its key here, add its rule to notifications/rules.ts, add its email copy to
// notifications/templates.ts, and call notify()/notifyMany() from the module that owns it. Nothing else changes.
// "investment.activated" (Slice 3, 6.9) fires from investments/activation.ts's activateInvestment(), the approval action's
// execute() callback (see approvals/registry.ts's ApprovalExecutionResult for how a notification written inside execute()
// still gets dispatched after the outer transaction commits).
export type NotificationEventType =
  | "kyc.submitted"
  | "kyc.approved"
  | "kyc.rejected"
  | "kyc.more_info_requested"
  | "kyc.case_awaiting_review"
  // KYC/KYB document expiry (kyc/expiryAlerts.ts, the daily pass), once per document per threshold. The investor: a bell item per document,
  // fixed copy, the case id alone (never a screening result, risk level or reviewer). The compliance roles: one summary per case per threshold
  // per run with the count and the investor (`showsDocumentExpiry`), linking to the case. Nothing changes the KYC status.
  | "kyc.document_expiring"
  | "kyc.document_expired"
  | "kyc.documents_expiring"
  | "kyc.documents_expired"
  // Document requests on an approved case (kyc/documentRequests.ts). The investor: asked for a document, and told when the one they uploaded
  // was not accepted (bell + update email, the case id alone). The compliance roles: the requested document was uploaded (work, the case id).
  // Never a document number, name or reason in the payload or the email.
  | "kyc.document_requested"
  | "kyc.document_request_rejected"
  | "kyc.document_request_submitted"
  // Two-person approval of a High-risk KYC case (kyc/approval.ts): raised to every other compliance person when the first approves it.
  | "kyc.second_approval_needed"
  // Someone on a KYC case must be screened again (kyc/rescreen.ts): a corrected name or identity detail, or a confirmed match after approval.
  // Every compliance person; the case id only. The investor is never told.
  | "kyc.rescreen_required"
  | "investment.activated"
  // Fired from payments/service.ts's flagReversalAfterActivation — the ONE reversal case this
  // codebase deliberately does not ledger-unwind (see CLAUDE.md's deposit-reversal entry). This
  // is the "impossible to miss" mechanism for that case: every PAYMENTS_ADMIN_ROLES holder gets
  // it, same shape as kyc.case_awaiting_review notifying every compliance admin.
  | "payments.deposit_reversed_after_activation"
  // Fired from investments/paymentSent.ts when an investor says they have sent their payment.
  // Every PAYMENTS_ADMIN_ROLES holder gets it so someone knows a transfer is on its way. It is
  // a heads-up only — nothing is confirmed until the deposit itself is matched.
  | "investment.payment_declared"
  // Fired from packages/bankDetails.ts's savePackageBankDetails. A package's receiving bank
  // account changes immediately with no approval, so this email to every PAYMENTS_ADMIN_ROLES
  // holder is what keeps the change from being quiet. It says which package and who changed it;
  // it never carries any of the account (see the template's own note).
  | "bank_details.changed"
  // Fired from packages/terms.ts when a package's return terms (its ROI range, the range per tenure or the
  // investor's default share of profit) change. No approval, so this email to every PAYMENTS_ADMIN_ROLES
  // holder, with an audit entry, is what keeps the change from being quiet. It names the package and who.
  | "package.terms_changed"
  // Told to every holder of a package (audience: investor, in-app only, fixed copy, payload = the package id alone) when an operational update is
  // published for it (packages/updates.ts, in the transaction that publishes it). Editing a published update never fires it again.
  | "package.update_published"
  // Told to every holder of a category (audience: investor, in-app only, fixed copy, payload = the project id alone) when an update is
  // published on one of its visible projects (categories/projectUpdates.ts, in the publishing transaction). Edits and retractions tell no one.
  | "category.project_update_published"
  // The rest of the investment's own journey, told to the investor (audience: investor): the
  // agreement was signed (signEnvelope), funds arrived and the investment now waits on an
  // administrator (recordFundsReceivedInTx), funds arrived but fall too far short to activate
  // (same place), or the bank reversed the payment before activation (reverseAfterFunding).
  // "investment.activated" above completes the set. None of them carries an amount.
  | "investment.agreement_signed"
  | "investment.funds_received"
  | "investment.funding_shortfall"
  | "investment.payment_reversed"
  // Told to every PAYMENTS_ADMIN_ROLES holder (audience: admin), for the money-side moments
  // nobody is otherwise prompted about: funds arrived and an activation approval now waits
  // (nothing else tells an approver a request exists), a shortfall too big to absorb (no
  // approval is raised for it, so there is nothing in any queue), a deposit no investment
  // claimed (held in suspense), and a pre-activation reversal the system unwound on its own.
  | "investment.awaiting_activation"
  | "payments.funding_shortfall"
  | "payments.deposit_unmatched"
  | "payments.deposit_reversed_before_activation"
  // Refunds (Slice 3, 6.8a). A refund waits on an admin or super admin (the approvals framework
  // tells no approver a request exists, so this does); a refund's transfer could not be sent or
  // failed after it was accepted (a person must retry or abandon it); the bank reversed a deposit
  // that the company had already refunded (money is now out twice — needs a person at once). The
  // investor is told when their refund has been sent. None carries an amount or bank detail.
  | "payments.refund_awaiting_approval"
  | "payments.refund_failed"
  // Told to every PAYMENTS_ADMIN_ROLES holder when a refund the bank had reported delivered comes back
  // (refunds/service.ts's onReturnedAfterCompletion). Carries nothing about the refund.
  | "payments.refund_returned"
  | "payments.deposit_reversed_after_refund"
  | "investment.refund_sent"
  // Told to the investor (audience: investor) when the bank returns a refund that had been reported
  // delivered (refunds/service.ts's onReturnedAfterCompletion, through payments/returnNotice.ts): nothing
  // reached their account, check the bank details. Carries no amount and no account detail.
  | "investment.refund_returned"
  // Told to every PAYMENTS_ADMIN_ROLES holder when activation sets an overpayment's excess aside
  // (investments/activation.ts): the excess is the investor's own money, held until someone
  // refunds it, and nothing else would tell anyone it is there. Carries no amount.
  | "payments.overpayment_held"
  // Told to every PAYMENTS_ADMIN_ROLES holder by the periodic stuck-records check
  // (payments/stuckRecords.ts), once per newly found record kind per run: a payment notification that
  // never finished, money that arrived with no record, a matched deposit with no funds-received entry,
  // an unmatched deposit with no suspense entry, a bank reversal that arrived before its deposit was
  // recorded. Carry nothing about the record.
  | "payments.stuck_webhook_event"
  | "payments.stuck_payment_without_reconciliation"
  | "payments.stuck_applied_without_posting"
  | "payments.stuck_unmatched_without_hold"
  | "payments.stuck_reversal_before_deposit"
  // A published profit period whose accrual has not finished after the grace period (returns/stuckPeriods.ts).
  | "payments.stuck_profit_period"
  // Told to every PAYMENTS_ADMIN_ROLES holder by the daily profit-periods-due check (returns/periodsDue.ts): packages whose
  // next profit period could be entered now. Once the day a package is first due for a window, and one reminder seven days
  // later if it still is. Carry the packages' ids and names (the email lists the names), nothing else.
  | "returns.profit_periods_due"
  | "returns.profit_periods_due_reminder"
  // Told to every PAYMENTS_ADMIN_ROLES holder by the daily comparison with Airwallex
  // (payments/reverseReconciliation.ts), once per newly found record kind per run. Carry nothing
  // about the record.
  | "payments.reverse_deposit_missing_here"
  | "payments.reverse_deposit_differs"
  | "payments.reverse_deposit_missing_there"
  | "payments.reverse_transfer_differs"
  | "payments.reverse_transfer_missing_there"
  | "payments.reverse_transfer_slow"
  // Generic approvals framework hooks (Slice 3/4 gap-closing work — see CLAUDE.md's approvals
  // entry): fired by approvals/service.ts itself, not by an owning module, so every registered
  // action gets both halves for free. "approvals.request_raised" is the fallback used by an
  // action that hasn't named its own raiseNotificationType (registry.ts) — an action already
  // served by a nicer, specific template (refund:send's payments.refund_awaiting_approval,
  // investment:activate's investment.awaiting_activation) names that one instead, so raising
  // never fires two differently-worded emails for one event. The decide pair has no per-action
  // override — every action's maker hears the same two outcomes the same way. All three are the
  // deliberate, narrow exception to "no case data in an email" (see templates.ts): an approval is
  // an admin-to-admin workflow, not something that reaches an investor's inbox.
  | "approvals.request_raised"
  | "approvals.request_approved"
  | "approvals.request_rejected"
  // The maker took a pending request back — told to everyone who could have decided it. And the
  // information-only email for a request the super admin raised and executed in one step (no
  // decision is being asked of anyone).
  | "approvals.request_withdrawn"
  | "approvals.done_by_super_admin"
  // Told to the investor (audience: investor) about their own payout bank account: it just changed
  // (investors/bank/changes.ts, in the confirming transaction — the notice that lets them catch a
  // change they did not make). Carries no detail of the account. (When Airwallex will not accept the details an
  // investor saved, the investor is NOT emailed: payments admins are told instead, payments.bank_details_refused below.)
  | "investor.bank_details_changed"
  // Payouts (Slice 4, 6.3). Told to the investor (audience: investor), never carrying an amount, an account detail or
  // anything about a period's result: a payout was sent (the bank accepted the transfer), is held for something they
  // can fix (their bank details), or came back from the bank after being reported delivered.
  | "investor.payout_sent"
  | "investor.payout_held"
  | "investor.payout_returned"
  // The bank delivered a payout (investor, in-app), and a statement or payout advice is ready to open (investor, in-app).
  | "investor.payout_paid"
  | "investor.statement_ready"
  // Two documents written for the investor (statements/investorDocuments.ts), each in-app only: the investment confirmation once an investment is
  // active, and the withdrawal confirmation once a withdrawal is paid. (The signing certificate has no notice: the signing already sent one.)
  | "investor.investment_certificate_ready"
  | "investor.withdrawal_confirmation_ready"
  // Monthly statements (Slice 7.5): published after an admin approved the batch (investor, in-app AND email: the October 10 decision), or a corrected
  // version published in place of one already issued; the batch waiting for its approval (admins, raised through the approvals framework).
  | "investor.monthly_statement_ready"
  | "investor.monthly_statement_corrected"
  // Quarterly and annual statements (statements/periodic.ts): ONE notice per investor per published weekly batch (investor, in-app AND email), the
  // annual one when the week issued a year; a corrected one published in place of one already issued.
  | "investor.quarterly_statement_ready"
  | "investor.annual_statement_ready"
  | "investor.periodic_statement_corrected"
  | "statements.batch_awaiting_approval"
  // Reports (Slice 7.6): told to the admin who asked for one.
  | "reports.ready"
  | "reports.failed"
  // Support tickets (support/): the investor is told in the app of every admin reply; admins (admin and super admin) are told of a new
  // ticket, of an investor's reply (the assignee alone once the ticket is assigned) and of being assigned a ticket. None carries message text.
  | "investor.ticket_replied"
  // An admin set the ticket to resolved or closed (in-app only; fixed copy, no message text).
  | "investor.ticket_resolved"
  | "tickets.created"
  | "tickets.investor_replied"
  | "tickets.assigned"
  // Maturity (Slice 5): in the rules table now so the bell is complete; nothing raises it yet.
  | "investor.maturity_notice"
  // Slice 5: 30 days before an investment matures, every admin and super admin is told once (in-app and email); an admin then sends the investor their notice.
  | "maturity.approaching"
  // An investor told us what they want done with a matured (or about to mature) investment: every admin and super admin takes it forward.
  | "maturity.request_received"
  // A reinvestment: its terms are confirmed and the investor can start the new agreement (investor, in-app); the investor signed it and it waits to be funded and activated (payments admins).
  | "investor.reinvestment_ready"
  // Early exit (Clause 12): the investor asked (every admin and super admin), and the company answered (the investor, in-app: approved, rejected, deferred or conditions).
  | "early_exit.requested"
  | "investor.early_exit_decided"
  // An admin declined the investor's maturity request (maturity/reinvestment.ts): the investor is told there is an answer, never the note.
  | "investor.maturity_request_declined"
  | "maturity.reinvestment_ready_to_fund"
  // Account closure (account-closure/): an admin turned the request down (in-app, the reason is on the request's status), the
  // account was closed (email, since the holder can no longer sign in to see anything), and a request arrived (every admin and super admin).
  | "investor.account_closure_rejected"
  | "investor.account_closed"
  | "account.closure_requested"
  // Airwallex will not accept the bank details an investor saved: told to payments admins, who follow up with the investor.
  | "payments.bank_details_refused"
  // An investor's payout bank details took effect (investors/bank/changes.ts: first details, or a change once its code is confirmed): told to
  // payments admins, who check where payouts and refunds will now go. The investor profile id only, never a detail of the account.
  | "investors.bank_details_changed"
  // Told to every PAYMENTS_ADMIN_ROLES holder (audience: admin): a payout transfer failed or was refused and needs a
  // person to retry it; the bank returned a payout; a build found lines that must be held (the held list shows which);
  // the minimum payout or the sending switch was changed by someone (named, so the change is never quiet); a settlement
  // notice did not match its transfer (a finding was recorded, nothing was changed).
  | "payments.payout_failed"
  // Withdrawals of a settled investment's principal (Slice 5): the investor is told in the app that one is on its way, paid, held for something they
  // can fix (their bank details) or came back from the bank; the payments admins when one failed or came back. None carries an amount or an account.
  | "investor.withdrawal_sent"
  | "investor.withdrawal_paid"
  | "investor.withdrawal_held"
  | "investor.withdrawal_returned"
  | "payments.withdrawal_failed"
  | "payments.withdrawal_returned"
  | "payments.payout_returned"
  | "payments.payouts_held"
  | "payments.payout_minimum_changed"
  | "payments.payout_sending_changed"
  // The super admin changed whether outgoing payments are sent through Airwallex or paid by hand (payments/channel.ts); the payments admins are told who.
  | "payments.outbound_rail_changed"
  | "payments.reverse_transfer_event_mismatch"
  // Pooled investments (pools/): a pool is ready and waits for its ONE activation approval (told to the approvers by the approvals framework);
  // a pool lost a member without an administrator doing it (a refund or a bank reversal) and needs a replacement; a pooled investment's money is
  // in and no pool has it yet; and the periodic reminder that some have waited too long. Payments admins; none carries an amount or a name.
  | "pools.awaiting_activation"
  | "pools.member_left"
  | "payments.pooled_investment_unassigned"
  | "payments.pooled_investments_waiting"
  // A pool is waiting for an approval that no longer exists (it was turned down): reported once, because no approval queue shows it.
  | "pools.stuck_without_request"
  // Agents and commissions (Slice 6). Told to the agent (audience: agent), in the app only and never with an amount, a name or an
  // account: an investor was linked to them; a commission was recorded, is being paid, was paid, is held for something they can
  // fix (their bank details), was returned by the bank, or was taken back; a debt now stands against them; their account was
  // lapsed or reinstated; their licence is close to expiring; one of their own notes has a reminder due today (never its text); and
  // (also by email, the one security message) their payout bank details changed.
  | "agent.investor_linked"
  | "agent.commission_recorded"
  | "agent.commission_sent"
  | "agent.commission_paid"
  | "agent.commission_held"
  | "agent.commission_returned"
  | "agent.commission_clawed_back"
  | "agent.debt_opened"
  | "agent.lapsed"
  | "agent.reinstated"
  | "agent.licence_expiring"
  | "agent.reminder_due"
  | "agent.bank_details_changed"
  // Told to admins (audience: admin): an agent's licence is close to expiring, or an agent was lapsed (by the daily pass or by a
  // person); a commission transfer failed, came back from the bank, or lines were held by a build; a clawback could not be fully
  // offset, so the agent owes the rest; the commission settings or tiers were changed (named, so the change is never quiet);
  // recording a commission took the company's share below zero.
  | "agents.licence_expiring"
  | "agents.agent_lapsed"
  | "commissions.payment_failed"
  | "commissions.payment_returned"
  | "commissions.payments_held"
  | "commissions.debt_opened"
  | "commissions.settings_changed"
  | "commissions.tiers_changed"
  | "commissions.share_negative";

// The event -> channel table lives in rules.ts; re-exported so existing imports keep working.
export { NOTIFICATION_EVENT_CHANNELS } from "./rules";
