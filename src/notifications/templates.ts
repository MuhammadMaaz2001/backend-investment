import { env } from "../config/env";
import { NotificationEventType } from "./events";
import { ruleFor } from "./rules";
import { BRAND } from "../config/brand";

// CRITICAL, per CLAUDE.md/the task this shipped under: email is an insecure channel. Every
// template body below says only that something happened and to sign in to see it — never a
// document, a date of birth, an address, a screening/risk result, or a decision's written
// reason (notes). Bodies are deliberately static strings with NO interpolation of anything
// case-specific, so there is no code path by which a future edit could accidentally leak case
// data into an email — render never sees a kycId, a name, or anything else about the specific
// case, only the fixed event type, EXCEPT the named flags below, each of which reads exactly the
// one or two fields it names from the payload and nothing else:
//   - `showsActor`/`showsPackage` — both only on "a package's receiving bank details were
//     changed": the admin's email, and the package's name.
//   - `showsDocumentExpiry` — only on the two KYC document expiry summaries (kyc/expiryAlerts.ts, one per case):
//     `documentCount`, `investorCount` and each of `investors` (name and RFID), nothing else; admin-to-admin only.
//   - `showsPackageNames` — only on the two profit-periods-due notices (returns/periodsDue.ts): each of `packageNames`,
//     nothing else (no figure); admin-to-admin only.
//   - `showsApprovalSubject`/`showsApprovalLink` — the approvals framework's own raise/decide
//     emails (approvals/service.ts): investor name, investment reference, amount/currency, and a
//     direct link to the request. Deliberately admin-to-admin only — never an investor-audience
//     template — since these requests already carry this information to the people deciding on
//     them in the admin portal itself; email is just catching their attention faster.
//   - investor emails (rules.ts `audience: "investor"`) greet the reader by FIRST NAME, and an investor template with
//     `showsInvestmentRef` names the investment by its reference ("BX-100012"). Neither comes from the payload: dispatch reads
//     them from the database for the recipient alone (the reference only of an investment that is the recipient's own) and
//     passes them in as `EmailContext`. Nothing else personal, and never a figure.
// No promised timeframes either ("we'll review shortly" etc.)
// — none of this project's review SLAs are committed to in writing anywhere, so an email must
// not imply one.
//
// An investor or agent event has a template here only if its rule (notifications/rules.ts) lists the email channel: a bell-only
// investor update keeps its copy in rules.ts. EVERY admin event has one, emailed or not: a bell-only admin event's bell entry is
// this subject and first sentence (notifications/inApp.ts). Who an email is for (investor or admin portal link) is read from the rule.
interface NotificationTemplate {
  subject: string;
  body: string;
  /** Also print who made the change; see the note above. Admin-audience templates only. */
  showsActor?: boolean;
  /** Also print which package it concerns; see the note above. Admin-audience templates only. */
  showsPackage?: boolean;
  /**
   * Also print who/what an approval request concerns — investor name, investment reference,
   * amount — read from exactly `investorName`/`internalRef`/`amount`/`currency` on the payload
   * and nothing else. The deliberate, narrow exception to "no amounts" for the approvals
   * framework's own raise/decide emails (approvals/service.ts) — an admin-to-admin workflow
   * email, not one that reaches an investor. See CLAUDE.md's approvals entry.
   */
  showsApprovalSubject?: boolean;
  /** Points the button/sign-in link at this specific request instead of the generic portal
   * sign-in page, reading `approvalRequestId` from the payload. Admin-audience templates only. */
  showsApprovalLink?: boolean;
  /** Also print how many documents and which investors (name, RFID) a document expiry summary covers, read from exactly
   * `documentCount`/`investorCount`/`investors` on the payload. Admin-audience templates only. */
  showsDocumentExpiry?: boolean;
  /** Also print which packages it concerns, read from exactly `packageNames` on the payload. Admin-audience templates only. */
  showsPackageNames?: boolean;
  /** Investor-audience only: the body's `{investment}` reads "your investment BX-100012" (from `EmailContext.investmentRef`), else
   * "one of your investments". */
  showsInvestmentRef?: boolean;
}

const TEMPLATES: Partial<Record<NotificationEventType, NotificationTemplate>> = {
  "agent.bank_details_changed": {
    subject: "Your bank details changed",
    body: `The bank details for your ${BRAND.name} commission payments were changed. If this was not you, contact us straight away.`,
  },
  "agents.licence_expiring": {
    subject: "An agent licence is close to expiring",
    body: "An agent licence is close to its expiry date. Record the renewal in the admin portal, or the agent will be lapsed once it has expired.",
  },
  "agents.agent_lapsed": {
    subject: "An agent account has lapsed",
    body: "An agent account has lapsed: no new investors can be linked and no new commission is recorded until an administrator reinstates it. Sign in to the admin portal to see which agent and why.",
  },
  "commissions.payment_failed": {
    subject: "A commission payment could not be sent",
    body: "A commission transfer failed or was refused and needs a person to retry it. Sign in to the admin portal to review.",
  },
  "commissions.payment_returned": {
    subject: "A commission payment came back from the bank",
    body: "The bank returned a commission payment after reporting it delivered. It is held until a person releases it. Sign in to the admin portal to review.",
  },
  "commissions.payments_held": {
    subject: "Some commission payments were held",
    body: "A commission batch build held some payments (a lapsed or deactivated agent, or bank details that are missing or not accepted). Sign in to the admin portal to see which.",
  },
  "commissions.debt_opened": {
    subject: "An agent owes commission back",
    body: "A commission that had already been paid was taken back, so it will be deducted from the agent later payments, and whatever cannot be deducted is recorded as owed. Sign in to the admin portal to review.",
  },
  "commissions.settings_changed": {
    subject: "The commission settings were changed",
    body: "A commission setting (the floor, the clawback period, the minimum payment, when commission becomes payable, whether payment is held while an agent is lapsed, or the capability targets) was changed. Sign in to the admin portal to review the change. If you were not expecting it, contact the other administrators straight away.",
    showsActor: true,
  },
  "commissions.tiers_changed": {
    subject: "The commission tiers were changed",
    body: "The commission tiers were changed by the super admin. They apply to commissions recorded from now on; earlier ones keep the tier they were recorded with. Sign in to the admin portal to review the change.",
    showsActor: true,
  },
  "commissions.share_negative": {
    subject: `${BRAND.companyLabel} share went below zero after a commission`,
    body: `Recording a commission took the ${BRAND.companyWord} share account below zero, because no profit has been earned yet to cover it. This is expected before profit exists; finance should review it. Sign in to the admin portal to see the balance.`,
  },
  "kyc.documents_expiring": {
    subject: "KYC documents are about to expire",
    body: "Identity or company documents on an approved KYC case are close to their expiry date. Open the case in the admin portal to see them and ask the investor for a current one. No KYC status has been changed.",
    showsDocumentExpiry: true,
  },
  "kyc.documents_expired": {
    subject: "KYC documents have expired",
    body: "Identity or company documents on an approved KYC case have reached their expiry date. Open the case in the admin portal to see them and ask the investor for a current one. No KYC status has been changed.",
    showsDocumentExpiry: true,
  },
  "kyc.document_request_submitted": {
    subject: "A requested KYC document was uploaded",
    body: "An investor uploaded a document that compliance asked for. Sign in to the admin portal to review it on the KYC case.",
  },
  "kyc.second_approval_needed": {
    subject: "A High-risk KYC approval needs a second person",
    body: "A compliance colleague has approved a High-risk KYC case. It needs a second person to confirm the approval before the investor is approved. The person who approved it first cannot confirm it.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
  "kyc.rescreen_required": {
    subject: "A KYC case must be screened again",
    body: "Someone on a KYC case must be screened again: the investor changed their name or identity details, or a screening on an approved case found a confirmed match. Until a new sanctions and PEP screening is recorded, the case cannot be approved and the investor's investments cannot be activated. Sign in to the admin portal to open the case. The investor has not been told.",
  },
  "kyc.case_awaiting_review": {
    subject: "A KYC case is awaiting review",
    body: "A KYC case needs compliance review. Sign in to the admin portal to view the queue.",
  },
  "payments.deposit_reversed_after_activation": {
    subject: "A deposit was reversed after its investment was activated",
    body: "A deposit that funded an active investment has been reversed by the bank. No automatic action has been taken — sign in to the admin portal to review.",
  },
  "investment.payment_declared": {
    subject: "An investor says they have sent a payment",
    body: "An investor has told us they have sent a payment for an investment. It has not been received or confirmed yet — sign in to the admin portal to see which investment and to watch for the deposit.",
  },
  "bank_details.changed": {
    subject: "A package's receiving bank details were changed",
    body: `The bank account that investors are told to send their money to for one of ${BRAND.company}'s packages has been changed. Investors who were already shown payment instructions keep the account they were shown; everyone else will be shown the new one. Sign in to the admin portal to review the change. If you were not expecting it, contact the other administrators straight away.`,
    showsActor: true,
    showsPackage: true,
  },
  "package.terms_changed": {
    subject: "A package's return terms were changed",
    body: `The return terms of one of ${BRAND.company}'s packages (its ROI range, its range for each tenure, or the investor's default share of profit) have been changed. They apply to new investments only: investments already signed keep the terms they signed with. Sign in to the admin portal to review the change. If you were not expecting it, contact the other administrators straight away.`,
    showsActor: true,
    showsPackage: true,
  },
  "investment.awaiting_activation": {
    subject: "An investment is funded and waiting for approval",
    body: "Funds have arrived for an investment and it is now waiting for an activation approval.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
  "payments.funding_shortfall": {
    subject: "A payment is too far short to activate an investment",
    body: "A payment arrived for an investment but it is short of the agreed amount by more than we absorb automatically. Nothing will happen until an administrator decides how to resolve it. Sign in to the admin portal to review.",
  },
  "payments.deposit_unmatched": {
    subject: "A deposit could not be matched to an investment",
    body: "A deposit has arrived that could not be matched to an investment. It is being held aside until an administrator matches it. Sign in to the admin portal to review.",
  },
  "payments.deposit_reversed_before_activation": {
    subject: "A deposit was reversed before its investment was activated",
    body: "A deposit for an investment that had not yet been activated has been reversed by the bank. The funds-received entry was reversed automatically and the investment is no longer funded. Sign in to the admin portal to review.",
  },
  "payments.refund_awaiting_approval": {
    subject: "A refund is waiting for your approval",
    body: "A refund has been raised and is waiting for an administrator to approve or reject it. Nothing is sent until it is approved.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
  "payments.refund_failed": {
    subject: "A refund could not be completed",
    body: "A refund that was approved has not gone through. The money has not reached the recipient. Sign in to the admin portal to see why and to retry it or cancel it.",
  },
  "payments.refund_returned": {
    subject: "A refund that was sent has come back",
    body: `The bank returned a refund after it had been reported as delivered. The money is back with ${BRAND.company} and the records have been put back as they were, so the refund can be raised again once the recipient's details are right. Sign in to the admin portal to see which one and why.`,
  },
  "payments.deposit_reversed_after_refund": {
    subject: "A deposit was reversed after it had already been refunded",
    body: `The bank has reversed a deposit that ${BRAND.company} had already refunded, so the money may have gone out twice. No automatic action has been taken. Sign in to the admin portal to review it straight away.`,
  },
  "investor.bank_details_changed": {
    subject: `The bank details for your ${BRAND.name} payouts were changed`,
    body: `The bank account your payouts and refunds are sent to was just changed on your ${BRAND.name} account. If you made this change, there is nothing more to do. If you did not, please contact our support team straight away.`,
  },
  // Investor update emails (rules.ts `investorEmailed`): one plain line that there is an update and where, a link to the page, no figure.
  "kyc.approved": {
    subject: "An update on your KYC application",
    body: "There's an update on your KYC application. Sign in to see it.",
  },
  "kyc.rejected": {
    subject: "An update on your KYC application",
    body: "There's an update on your KYC application. Sign in to see it.",
  },
  "kyc.more_info_requested": {
    subject: "An update on your KYC application",
    body: "There's an update on your KYC application. Sign in to see it.",
  },
  "kyc.document_requested": {
    subject: "We need an updated document",
    body: `We need an updated document for your ${BRAND.name} account. Sign in and open your KYC page to see which one and upload it.`,
  },
  "kyc.document_request_rejected": {
    subject: "Your document could not be accepted",
    body: `A document you uploaded for your ${BRAND.name} account could not be accepted. Sign in and open your KYC page to see why and upload another.`,
  },
  "investment.funds_received": {
    subject: "We have received your payment",
    body: "There's an update on {investment}. Sign in to see it.",
    showsInvestmentRef: true,
  },
  "investment.funding_shortfall": {
    subject: "Action needed on your payment",
    body: "There's an update on {investment}. Sign in to see it.",
    showsInvestmentRef: true,
  },
  "investment.activated": {
    subject: "Your investment is now active",
    body: "There's an update on {investment}. Sign in to see it.",
    showsInvestmentRef: true,
  },
  "investor.payout_paid": {
    subject: "A payout has been paid",
    body: "There's an update on {investment}. Sign in to see it.",
    showsInvestmentRef: true,
  },
  "investor.withdrawal_paid": {
    subject: "A withdrawal has been paid",
    body: "There's an update on {investment}. Sign in to see it.",
    showsInvestmentRef: true,
  },
  "investor.early_exit_decided": {
    subject: "We have answered your early exit request",
    body: "There's an update on {investment}. Sign in to see it.",
    showsInvestmentRef: true,
  },
  "investor.reinvestment_ready": {
    subject: "An update on your maturity request",
    body: "There's an update on {investment}. Sign in to see it.",
    showsInvestmentRef: true,
  },
  "investor.maturity_request_declined": {
    subject: "An update on your maturity request",
    body: "There's an update on {investment}. Sign in to see it.",
    showsInvestmentRef: true,
  },
  "investor.ticket_replied": {
    subject: "We have replied to your support request",
    body: "There's an update on your support request. Sign in to see it.",
  },
  "investor.monthly_statement_ready": {
    subject: "Your monthly statement is ready",
    body: `A new statement is ready in your ${BRAND.name} account. Sign in to see it.`,
  },
  "investor.monthly_statement_corrected": {
    subject: "A corrected statement is ready",
    body: `A corrected statement is ready in your ${BRAND.name} account. Sign in to see it.`,
  },
  "investor.quarterly_statement_ready": {
    subject: "Your quarterly statement is ready",
    body: `A new statement is ready in your ${BRAND.name} account. Sign in to see it.`,
  },
  "investor.annual_statement_ready": {
    subject: "Your annual statement is ready",
    body: `A new statement is ready in your ${BRAND.name} account. Sign in to see it.`,
  },
  "investor.periodic_statement_corrected": {
    subject: "A corrected statement is ready",
    body: `A corrected statement is ready in your ${BRAND.name} account. Sign in to see it.`,
  },
  "investors.bank_details_changed": {
    subject: "An investor's payout bank details changed",
    body: "An investor's payout bank details were changed. Payouts and refunds go to the new account once it has been checked. Sign in to the admin portal to see which investor.",
  },
  "statements.batch_awaiting_approval": {
    subject: "A batch of investor statements is waiting for approval",
    body: "A batch of investor statements has been prepared and is waiting for approval. Sign in to the admin portal to review it. Nothing reaches an investor until it is approved.",
  },
  "reports.ready": {
    subject: `Your ${BRAND.name} report is ready`,
    body: "A report you asked for is ready. Sign in to the admin portal to download it.",
  },
  "reports.failed": {
    subject: "A report could not be produced",
    body: "A report you asked for could not be produced. Sign in to the admin portal to see which one and try again.",
  },
  "investor.account_closed": {
    subject: `Your ${BRAND.name} account has been closed`,
    body: `Your ${BRAND.name} account has been closed at your request, and you can no longer sign in. The records we are required to keep are kept. If you did not ask for this, please contact our support team.`,
  },
  "account.closure_requested": {
    subject: "An investor has asked to close their account",
    body: `An investor has asked for their ${BRAND.name} account to be closed. Sign in to the admin portal to see whether anything still stands in the way and to approve or reject it.`,
  },
  "maturity.approaching": {
    subject: "An investment is about to mature",
    body: "An investment is approaching its maturity date. Sign in to the admin portal to see which one and to send the investor their maturity notice.",
  },
  "maturity.reinvestment_ready_to_fund": {
    subject: "A reinvestment has been signed and is ready to activate",
    body: "An investor has signed the new agreement for a reinvestment of their matured principal. Sign in to the admin portal to raise its activation for approval.",
  },
  "pools.awaiting_activation": {
    subject: "A pool of investments is funded and waiting for approval",
    body: "Every investment in a pool has been paid for, and the pool is now waiting for one activation approval that will activate all of them together.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
  "pools.member_left": {
    subject: "A pool lost an investment and needs a replacement",
    body: "An investment in a pool was cancelled or its payment was taken back, so the pool can no longer be activated as it stood. Sign in to the admin portal to find the pool and add another investment to it.",
  },
  "payments.pooled_investment_unassigned": {
    subject: "A pooled investment has been paid for and is waiting for a pool",
    body: "An investor who agreed to be pooled has paid for their investment, but it is not in a pool yet. Sign in to the admin portal and filter the investments by Unassigned to put it in a pool.",
  },
  "payments.pooled_investments_waiting": {
    subject: "Paid pooled investments are still waiting for a pool",
    body: "One or more investments that have been paid for are still not in a pool after the waiting time set for this reminder. Sign in to the admin portal and filter the investments by Unassigned to put them in a pool, or arrange a refund.",
  },
  "pools.stuck_without_request": {
    subject: "A pool is waiting for an approval that was turned down",
    body: "The activation of a pool was turned down, so it is not waiting for anyone to decide it. Sign in to the admin portal to change its investments or ask for approval again.",
  },
  "early_exit.requested": {
    subject: "An investor has asked to exit early",
    body: "An investor has sent a written request to exit an investment before its maturity date. Sign in to the admin portal to read it and decide whether to approve, reject, defer or attach conditions.",
  },
  "maturity.request_received": {
    subject: "An investor has said what they want to do at maturity",
    body: "An investor has asked to withdraw, or to reinvest, an investment that is maturing. Sign in to the admin portal to read their request and take it forward.",
  },
  "tickets.created": {
    subject: "An investor has opened a support ticket",
    body: "An investor has opened a new support ticket. Sign in to the admin portal to read it and reply.",
  },
  "tickets.investor_replied": {
    subject: "An investor has replied to a support ticket",
    body: "An investor has replied to a support ticket. Sign in to the admin portal to read the reply.",
  },
  "tickets.assigned": {
    subject: "A support ticket was assigned to you",
    body: "A support ticket has been assigned to you. Sign in to the admin portal to read it and reply.",
  },
  "payments.bank_details_refused": {
    subject: "An investor's bank details were not accepted",
    body: "Airwallex would not accept the payout bank details an investor saved, so payouts and refunds to that account are held until they are corrected. Someone needs to follow up with the investor. Sign in to the admin portal to see which account.",
  },
  "payments.payout_failed": {
    subject: "A payout could not be sent",
    body: "A payout transfer was refused or failed and has not reached the investor. It will not be sent again unless someone retries it. Sign in to the admin portal to see which one, why, and to retry it.",
  },
  "payments.withdrawal_failed": {
    subject: "A withdrawal could not be sent",
    body: "A withdrawal transfer was refused or failed and has not reached the investor. It will not be sent again unless someone retries it. Sign in to the admin portal to see which one, why, and to retry or cancel it.",
  },
  "payments.withdrawal_returned": {
    subject: "A withdrawal that was sent has come back",
    body: `The bank returned a withdrawal after it had been reported as delivered. The money is back with ${BRAND.company}, the records have been put back as they were, and the withdrawal is held until someone releases it. Sign in to the admin portal to see which one.`,
  },
  "payments.payout_returned": {
    subject: "A payout that was sent has come back",
    body: `The bank returned a payout after it had been reported as delivered. The money is back with ${BRAND.company}, the records have been put back as they were, and the payout is held until someone releases it for the next batch. Sign in to the admin portal to see which one.`,
  },
  "payments.payouts_held": {
    subject: "Some payouts are being held",
    body: "A payout run found payouts that cannot be sent yet, for example because an investor's bank details are not valid. They will not be sent. Sign in to the admin portal to see which ones and why.",
  },
  "payments.payout_minimum_changed": {
    subject: "The minimum payout was changed",
    body: `The smallest amount ${BRAND.company} pays out in one payout was changed. Amounts below it roll into the investor's next payout. Sign in to the admin portal to see the new figure.`,
    showsActor: true,
  },
  "payments.payout_sending_changed": {
    subject: "Sending payouts was switched on or off",
    body: "The switch that allows approved payouts to be sent to the bank was changed. While it is off, approved payouts wait and nothing is sent. Sign in to the admin portal to see its current state.",
    showsActor: true,
  },
  "payments.outbound_rail_changed": {
    subject: "How outgoing payments are made was changed",
    body: "The setting that decides whether outgoing payments are sent through the bank network or paid by hand and recorded was changed. Sign in to the admin portal to see the current setting.",
    showsActor: true,
  },
  "payments.reverse_transfer_event_mismatch": {
    subject: "A bank notice did not match a transfer we sent",
    body: "A settlement notice named one of our outgoing transfers but its amount or currency did not match what we sent. Nothing was changed. Sign in to the admin portal to see the difference and check it with the bank.",
  },
  "payments.overpayment_held": {
    subject: "An investor sent more than they agreed to invest",
    body: "An investor's payment was more than the amount on their agreement. Only the agreed amount went into the investment; the extra has been set aside and still belongs to the investor. Sign in to the admin portal to find the investment and refund the extra.",
  },
  "payments.stuck_webhook_event": {
    subject: "A payment notification from the bank did not finish processing",
    body: "A notification from the bank about a payment has not been fully processed, even after it was retried. Money may have arrived without being recorded. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "payments.stuck_payment_without_reconciliation": {
    subject: "A payment was received but not recorded",
    body: "A payment has arrived from the bank but has not been matched or held anywhere, so it is not visible on the reconciliation screen. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "payments.stuck_applied_without_posting": {
    subject: "A matched payment is missing its accounting entry",
    body: "A payment was matched to an investment but the entry recording it as received is missing, so the investor's balance does not include it. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "payments.stuck_unmatched_without_hold": {
    subject: "An unmatched payment is not being held",
    body: "A payment that could not be matched to an investment has no entry holding it aside, so the money is not accounted for. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "payments.stuck_reversal_before_deposit": {
    subject: "The bank took back a payment our records still show as received",
    body: "The bank reversed a payment before we had recorded it, so the reversal could not be applied, and the payment has since been recorded as received. The money has gone back but our records do not show it. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "returns.profit_periods_due": {
    subject: "Profit periods are due to be entered",
    body: "A quarter has ended and one or more packages have no profit period entered for it yet. Sign in to the admin portal and open Profit periods to draft them and send them for approval.",
    showsPackageNames: true,
  },
  "returns.profit_periods_due_reminder": {
    subject: "Reminder: profit periods are still due",
    body: "Since the earlier notice, one or more packages still have no profit period entered for the quarter that has ended. Sign in to the admin portal and open Profit periods to draft them and send them for approval.",
    showsPackageNames: true,
  },
  "payments.stuck_profit_period": {
    subject: "A published profit period has not finished being applied",
    body: "A profit period was published but some investments have still not been credited their share, so it has not finished. It is retried automatically; if it stays stuck, sign in to the admin portal and open the profit periods to see which one.",
  },
  "payments.reverse_deposit_missing_here": {
    subject: "The bank has a payment we have no record of",
    body: "The daily comparison with the bank found a payment received there that is not in our records. Money may have arrived without being recorded. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "payments.reverse_deposit_differs": {
    subject: "A payment is recorded differently here and at the bank",
    body: "The daily comparison with the bank found a received payment whose amount or state is not the same in our records. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "payments.reverse_deposit_missing_there": {
    subject: "A payment we recorded is not at the bank",
    body: "The daily comparison with the bank could not find a payment that our records show as received. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "payments.reverse_transfer_differs": {
    subject: "A payment we sent is recorded differently at the bank",
    body: `The daily comparison with the bank found a transfer ${BRAND.company} sent whose state or amount is not the same in our records, for example one the bank says is delivered that we still show as waiting, or one the bank says has failed. Sign in to the admin portal and open the payment checks to see which one.`,
  },
  "payments.reverse_transfer_missing_there": {
    subject: "A payment we sent cannot be found at the bank",
    body: "The daily comparison with the bank could not find a transfer that our records show as sent, or the bank has a transfer we have not recorded. Sign in to the admin portal and open the payment checks to see which one.",
  },
  "payments.reverse_transfer_slow": {
    subject: "A payment we sent is taking unusually long",
    body: "A transfer we sent is still not marked as delivered at the bank, well past the time such transfers normally take. Sign in to the admin portal and open the payment checks to see which one.",
  },
  // The generic approvals framework hooks — see this module's header comment and
  // approvals/service.ts. Used by any registered action that hasn't named a more specific
  // raiseNotificationType of its own (registry.ts).
  "approvals.request_raised": {
    subject: "A request is waiting for your decision",
    body: "A request has been raised and is waiting for an administrator to approve or reject it.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
  "approvals.request_approved": {
    subject: "A request you raised has been approved",
    body: "A request you raised has been approved.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
  "approvals.request_rejected": {
    subject: "A request you raised has been rejected",
    body: "A request you raised has been rejected. Sign in to see why.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
  "approvals.request_withdrawn": {
    subject: "A request waiting for your decision was withdrawn",
    body: "The administrator who raised a request has withdrawn it, so nothing is waiting for you to decide.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
  "approvals.done_by_super_admin": {
    subject: "The super admin carried out an action directly",
    body: "The super admin has carried out an action directly, without a second approver. This is for your information; nothing is waiting for you to decide.",
    showsApprovalSubject: true,
    showsApprovalLink: true,
  },
};

const GENERIC_INVESTMENT = "one of your investments";

/** The email's subject and body for an event, or undefined if it has none (an event that is never emailed). */
export function emailCopyFor(type: string): { subject: string; body: string } | undefined {
  const template = TEMPLATES[type as NotificationEventType];
  return template ? { subject: template.subject, body: template.body.replace("{investment}", GENERIC_INVESTMENT) } : undefined;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

/**
 * What dispatch reads for the recipient alone and passes in (never the payload): the investor's first name, the reference of an
 * investment that is theirs, and, on an update email, the link that turns update emails off.
 */
export interface EmailContext {
  firstName?: string | null;
  investmentRef?: string | null;
  unsubscribeUrl?: string | null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface WrapOptions {
  ctaUrl: string;
  ctaLabel: string;
  greeting?: string;
  /** An update email's footer: where to change which emails arrive, and the one-click way to stop them. */
  settingsUrl?: string;
  unsubscribeUrl?: string | null;
  /** A digest's list of items, each a line and a link. */
  items?: { line: string; url: string }[];
  more?: string;
}

// One shared wrapper — every the company notification email looks the same (branding, an optional greeting, a short body, an optional
// list, a button, support contact, and on an update email the settings footer). Individual event templates supply only the subject
// and one line of body copy.
function wrapEmail(subject: string, body: string, o: WrapOptions): RenderedEmail {
  const text = [
    BRAND.name,
    "",
    ...(o.greeting ? [o.greeting, ""] : []),
    body,
    ...(o.items && o.items.length > 0 ? ["", ...o.items.map((i) => `- ${i.line}: ${i.url}`), ...(o.more ? [o.more] : [])] : []),
    "",
    `${o.ctaLabel}: ${o.ctaUrl}`,
    "",
    ...(o.settingsUrl ? [`You can choose which emails you receive in your notification settings: ${o.settingsUrl}`] : []),
    ...(o.unsubscribeUrl ? [`To stop these update emails: ${o.unsubscribeUrl}`] : []),
    `Need help? Contact us at ${env.SUPPORT_EMAIL}`,
  ].join("\n");

  const p = (inner: string, style = "margin:0 0 16px 0;font-size:16px;line-height:24px;") => `<p style="${style}">${inner}</p>`;
  const small = "margin:16px 0 0 0;font-size:13px;line-height:20px;color:#666666;";
  const list =
    o.items && o.items.length > 0
      ? `<ul style="margin:0 0 16px 0;padding-left:20px;font-size:15px;line-height:22px;">${o.items
          .map((i) => `<li style="margin-bottom:8px;"><a href="${escapeHtml(i.url)}" style="color:#0b2545;">${escapeHtml(i.line)}</a></li>`)
          .join("")}</ul>${o.more ? p(escapeHtml(o.more)) : ""}`
      : "";
  const footer = [
    o.settingsUrl ? p(`You can choose which emails you receive in your <a href="${escapeHtml(o.settingsUrl)}" style="color:#0b2545;">notification settings</a>.`, small) : "",
    o.unsubscribeUrl ? p(`<a href="${escapeHtml(o.unsubscribeUrl)}" style="color:#0b2545;">Stop these update emails</a>`, small) : "",
    p(`Need help? Contact us at <a href="mailto:${escapeHtml(env.SUPPORT_EMAIL)}" style="color:#0b2545;">${escapeHtml(env.SUPPORT_EMAIL)}</a>.`, small),
  ].join("");

  const html = `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background-color:#f4f5f7;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7;padding:24px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;">
            <tr>
              <td style="background-color:#0b2545;padding:20px 32px;">
                <span style="color:#ffffff;font-size:20px;font-weight:bold;letter-spacing:0.5px;">${BRAND.name}</span>
              </td>
            </tr>
            <tr>
              <td style="padding:32px;color:#1a1a1a;">
                ${o.greeting ? p(escapeHtml(o.greeting)) : ""}${p(escapeHtml(body))}${list}
                <p style="margin:24px 0;">
                  <a href="${escapeHtml(o.ctaUrl)}" style="background-color:#0b2545;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:6px;font-size:14px;display:inline-block;">${escapeHtml(o.ctaLabel)}</a>
                </p>
                ${footer}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { subject, text, html };
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

// The investors a document expiry summary names, at most this many; the rest are counted.
const DOCUMENT_EXPIRY_NAMES_SHOWN = 25;

function documentExpiryLine(p: Record<string, unknown> | null | undefined): string | null {
  const documents = typeof p?.documentCount === "number" ? p.documentCount : null;
  const investorCount = typeof p?.investorCount === "number" ? p.investorCount : null;
  if (documents === null || investorCount === null) return null;
  const listed = Array.isArray(p?.investors) ? (p.investors as unknown[]) : [];
  const names = listed.slice(0, DOCUMENT_EXPIRY_NAMES_SHOWN).flatMap((i) => {
    const name = asNonEmptyString((i as Record<string, unknown> | null)?.name);
    const rfid = asNonEmptyString((i as Record<string, unknown> | null)?.rfid);
    return name ? [rfid ? `${name} (${rfid})` : name] : [];
  });
  const more = investorCount - names.length;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  let line = `${plural(documents, "document", "documents")} for ${plural(investorCount, "investor", "investors")}`;
  if (names.length > 0) line += `: ${names.join(", ")}${more > 0 ? ` and ${plural(more, "other", "others")}` : ""}`;
  return `${line}.`;
}

// The packages a profit-periods-due notice names, at most this many; the rest are counted.
const PACKAGE_NAMES_SHOWN = 25;

function packageNamesLine(p: Record<string, unknown> | null | undefined): string | null {
  const names = (Array.isArray(p?.packageNames) ? (p.packageNames as unknown[]) : []).flatMap((n) => {
    const name = asNonEmptyString(n);
    return name ? [name] : [];
  });
  if (names.length === 0) return null;
  if (names.length === 1) return `The package is ${names[0]}.`;
  const shown = names.slice(0, PACKAGE_NAMES_SHOWN);
  const more = names.length - shown.length;
  const listed = more > 0 ? `${shown.join(", ")} and ${more} ${more === 1 ? "other" : "others"}` : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return `The packages are ${listed}.`;
}

const idOf = (p: Record<string, unknown> | null | undefined, key: string): string | null => {
  const id = asNonEmptyString(p?.[key]);
  return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
};

// Where an investor email's button goes in investor-web: the page the update is about. Built from one id of the payload, nothing else.
function investorPathFor(type: string, p: Record<string, unknown> | null | undefined): string {
  const investmentId = idOf(p, "investmentId");
  switch (type) {
    case "kyc.approved":
    case "kyc.rejected":
    case "kyc.more_info_requested":
    case "kyc.document_requested":
    case "kyc.document_request_rejected":
      return "/kyc";
    case "investment.funding_shortfall":
      return investmentId ? `/investments/${investmentId}/funding` : "/investments";
    case "investor.reinvestment_ready":
      return investmentId ? `/investments/${investmentId}/reinvest` : "/investments";
    case "investor.ticket_replied": {
      const ticketId = idOf(p, "ticketId");
      return ticketId ? `/support/${ticketId}` : "/support";
    }
    case "investor.monthly_statement_ready":
    case "investor.monthly_statement_corrected":
    case "investor.quarterly_statement_ready":
    case "investor.annual_statement_ready":
    case "investor.periodic_statement_corrected": {
      const statementId = idOf(p, "statementId");
      return statementId ? `/statements?statementId=${statementId}` : "/statements";
    }
    default:
      return investmentId ? `/investments/${investmentId}` : "";
  }
}

// Where an admin email (or digest line) goes in admin-web: the page the work is on. Built from one id of the payload; else the portal.
function adminPathFor(type: string, p: Record<string, unknown> | null | undefined): string {
  const path = (key: string, build: (id: string) => string, fallback = ""): string => {
    const id = idOf(p, key);
    return id ? build(id) : fallback;
  };
  switch (type) {
    case "kyc.case_awaiting_review":
    case "kyc.rescreen_required":
    case "kyc.document_request_submitted":
    case "kyc.documents_expiring":
    case "kyc.documents_expired":
      return path("kycId", (id) => `/compliance/${id}`, "/compliance");
    case "early_exit.requested":
      return "/money/early-exits";
    case "maturity.request_received":
      return "/money/maturity";
    case "tickets.created":
    case "tickets.investor_replied":
    case "tickets.assigned":
      return path("ticketId", (id) => `/support?ticketId=${id}`, "/support");
    case "investment.payment_declared":
      return path("investmentId", (id) => `/investments/${id}`);
    case "investors.bank_details_changed":
      return path("investorProfileId", (id) => `/investors/${id}`);
    case "payments.deposit_unmatched":
      return path("reconciliationId", (id) => `/reconciliation/${id}`, "/reconciliation");
    case "account.closure_requested":
      return "/compliance/closures";
    case "returns.profit_periods_due":
    case "returns.profit_periods_due_reminder":
      return "/money/profit-periods";
    default:
      return path("approvalRequestId", (id) => `/approvals/${id}`);
  }
}

/** The investor-web page where an investor turns update emails on or off. */
export const investorSettingsUrl = (): string => `${env.PORTAL_URL}/account/notifications`;

function firstNameOf(context: EmailContext | undefined): string | null {
  const first = (context?.firstName ?? "").trim().split(/\s+/)[0];
  return first ? first : null;
}

function approvalSubjectLine(p: Record<string, unknown> | null | undefined): string | null {
  const investorName = asNonEmptyString(p?.investorName);
  const internalRef = asNonEmptyString(p?.internalRef);
  const amount = asNonEmptyString(p?.amount);
  const currency = asNonEmptyString(p?.currency);
  const parts: string[] = [];
  if (investorName) parts.push(`investor ${investorName}`);
  if (internalRef) parts.push(`investment ${internalRef}`);
  if (amount && currency) parts.push(`${currency} ${amount}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

/** An admin item's one line and link, as the digest lists it: the email's subject plus, for an approval, who it concerns. */
export function adminDigestItem(type: string, payload?: unknown): { line: string; url: string } {
  const template = TEMPLATES[type as NotificationEventType];
  if (!template) throw new Error(`No email is written for notification type: ${type}`);
  const p = payload as Record<string, unknown> | null | undefined;
  const concerns = template.showsApprovalSubject ? approvalSubjectLine(p) : null;
  return { line: concerns ? `${template.subject} (${concerns})` : template.subject, url: `${env.ADMIN_PORTAL_URL}${adminPathFor(type, p)}` };
}

const countOf = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The daily digest: one email listing an admin's waiting items (notifications/digest.ts), at most `maxLines` of them. */
export function renderAdminDigest(items: { type: string; payload: unknown }[], maxLines: number): RenderedEmail {
  const shown = items.slice(0, maxLines).map((i) => adminDigestItem(i.type, i.payload));
  const rest = items.length - shown.length;
  return wrapEmail(`${BRAND.name}: ${countOf(items.length, "item", "items")} waiting for you`, "Here is what is waiting for you in the admin portal.", {
    ctaUrl: env.ADMIN_PORTAL_URL,
    ctaLabel: "Sign in",
    items: shown,
    more: rest > 0 ? `And ${countOf(rest, "more item", "more items")} in the admin portal.` : undefined,
  });
}

export function renderNotificationEmail(type: string, payload?: unknown, context?: EmailContext): RenderedEmail {
  const template = TEMPLATES[type as NotificationEventType];
  const rule = ruleFor(type);
  if (!template || !rule) {
    throw new Error(`No email is written for notification type: ${type}`);
  }
  const portalUrl = rule.audience === "admin" ? env.ADMIN_PORTAL_URL : rule.audience === "agent" ? env.AGENT_PORTAL_URL : env.PORTAL_URL;
  const p = payload as Record<string, unknown> | null | undefined;

  let body = template.body;
  if (template.showsInvestmentRef) {
    const ref = asNonEmptyString(context?.investmentRef);
    body = body.replace("{investment}", ref ? `your investment ${ref}` : GENERIC_INVESTMENT);
  }
  if (template.showsPackage) {
    const packageName = asNonEmptyString(p?.packageName);
    if (packageName) body = `${body} The package is ${packageName}.`;
  }
  if (template.showsActor) {
    const changedBy = asNonEmptyString(p?.changedByEmail);
    if (changedBy) body = `${body} The change was made by ${changedBy}.`;
  }
  if (template.showsApprovalSubject) {
    const concerns = approvalSubjectLine(p);
    if (concerns) body = `${body} It concerns ${concerns}.`;
  }

  if (template.showsDocumentExpiry) {
    const line = documentExpiryLine(p);
    if (line) body = `${body} ${line}`;
  }

  if (template.showsPackageNames) {
    const line = packageNamesLine(p);
    if (line) body = `${body} ${line}`;
  }

  if (rule.audience === "investor") {
    const firstName = firstNameOf(context);
    return wrapEmail(template.subject, body, {
      ctaUrl: `${portalUrl}${investorPathFor(type, p)}`,
      ctaLabel: "Sign in",
      greeting: firstName ? `Hello ${firstName},` : "Hello,",
      settingsUrl: rule.email === "update" ? investorSettingsUrl() : undefined,
      unsubscribeUrl: rule.email === "update" ? context?.unsubscribeUrl : undefined,
    });
  }

  let ctaUrl = rule.audience === "admin" ? `${portalUrl}${adminPathFor(type, p)}` : portalUrl;
  let ctaLabel = "Sign in";
  if (template.showsApprovalLink) {
    const approvalRequestId = asNonEmptyString(p?.approvalRequestId);
    if (approvalRequestId) {
      ctaUrl = `${env.ADMIN_PORTAL_URL}/approvals/${approvalRequestId}`;
      ctaLabel = "Review this request";
    }
  }

  return wrapEmail(template.subject, body, { ctaUrl, ctaLabel });
}
