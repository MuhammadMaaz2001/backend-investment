import { NotificationChannel } from "../generated/prisma/client";
import type { NotificationEventType } from "./events";
import { BRAND } from "../config/brand";

/**
 * THE rules table: for every notification event, who receives it and on which channel. Nothing else in the codebase decides
 * either (notifications/service.ts writes one row per channel listed here; notifications/dispatch.ts refuses to send an email
 * the table no longer lists). The compiler checks every event in events.ts has a rule.
 *
 * The policy (management, October 26, replacing the October 10 rule that investors are emailed only security and account messages):
 *  - INVESTORS get the bell for everything, and an EMAIL too for a few events that matter to them (`email: "update"`): a KYC decision,
 *    money received (or short), the investment active, a payout or withdrawal paid, an early exit or maturity request answered, a support
 *    reply, a statement ready. An update email says only that there is an update and where (no figure, nothing personal but the first name),
 *    and the investor can turn these off. Security and account messages (`email: "security"`) are always emailed: a change to their payout
 *    bank account and the closing of their account here, and the codes, resets and locks sent straight from the auth and bank modules.
 *  - ADMINS get the bell for everything, and an EMAIL only for work waiting on them (`email: "work"`: sent at once or in a daily digest, as
 *    each admin chooses) or for an alert about money or a setting that must never wait (`email: "alert"`: always at once, never in a digest).
 *    Each goes only to the roles that handle it, never to the maker of a request.
 *  - AGENTS are in-app only, except the one security message.
 *
 * `inApp` is the investor-facing bell copy, written for the person reading it: fixed strings, never built from the payload (the
 * same rule the email templates follow), so no amount, name or account can slip into a notification. An admin event has no
 * `inApp` of its own: its bell entry uses the email template's subject and body (notifications/inApp.ts).
 * `link` says which of the payload's ids is the thing the item opens (a type the frontend knows how to route, and the id).
 */

export type NotificationAudience = "investor" | "admin" | "agent";

/** What a bell item can open. The frontend maps each to a page. The OpenAPI enum is this list (notifications/schema.ts). */
export const NOTIFICATION_LINK_TYPES = ["investment", "statement", "statement_batch", "report", "ticket", "kyc", "account_closure", "approval_request", "refund", "reconciliation", "investment_pool", "commission", "agent", "note", "package", "project"] as const;
export type NotificationLinkType = (typeof NOTIFICATION_LINK_TYPES)[number];

/**
 * Why an event is emailed, which decides how (notifications/dispatch.ts, notifications/digest.ts):
 *  - `security`: an investor's or agent's security/account message; always sent, never capped.
 *  - `update`: an investor update; sent unless the investor turned update emails off, capped per day, a repeat skipped.
 *  - `work`: something waiting on an admin; at once or in the daily digest (the admin's choice), capped per hour, a repeat skipped.
 *  - `alert`: money or a setting an admin must know of at once; always sent at once, never in a digest, never capped.
 */
export type EmailKind = "security" | "update" | "work" | "alert";

export interface NotificationRule {
  audience: NotificationAudience;
  channels: NotificationChannel[];
  /** Set exactly when `channels` lists email. */
  email?: EmailKind;
  inApp?: { title: string; text: string };
  link?: { type: NotificationLinkType; payloadKey: string };
}

const IN_APP = NotificationChannel.in_app;
const EMAIL = NotificationChannel.email;

type Link = NotificationRule["link"];

// An investor update the investor is also emailed about (they may turn these emails off). Fixed text, no figure.
const investorEmailed = (title: string, text: string, link?: Link): NotificationRule => ({ audience: "investor", channels: [IN_APP, EMAIL], email: "update", inApp: { title, text }, link });
// An investor update: the bell and nothing else.
const investorUpdate = (title: string, text: string, link?: Link): NotificationRule => ({ audience: "investor", channels: [IN_APP], inApp: { title, text }, link });
// An investor security/account message: the bell AND an email that cannot be turned off.
const investorSecurity = (title: string, text: string, link?: Link): NotificationRule => ({ audience: "investor", channels: [IN_APP, EMAIL], email: "security", inApp: { title, text }, link });
// An agent update: the bell and nothing else (agents get an email only for a security message).
const agentUpdate = (title: string, text: string, link?: Link): NotificationRule => ({ audience: "agent", channels: [IN_APP], inApp: { title, text }, link });
const agentSecurity = (title: string, text: string, link?: Link): NotificationRule => ({ audience: "agent", channels: [IN_APP, EMAIL], email: "security", inApp: { title, text }, link });
// An admin event: the bell only.
const admin = (link?: Link): NotificationRule => ({ audience: "admin", channels: [IN_APP], link });
// Work waiting on an admin: the bell and an email, at once or in the daily digest.
const adminWork = (link?: Link): NotificationRule => ({ audience: "admin", channels: [IN_APP, EMAIL], email: "work", link });
// An admin alert: the bell and an email, always at once.
const adminAlert = (link?: Link): NotificationRule => ({ audience: "admin", channels: [IN_APP, EMAIL], email: "alert", link });

const investment: Link = { type: "investment", payloadKey: "investmentId" };
const kyc: Link = { type: "kyc", payloadKey: "kycId" };
const approval: Link = { type: "approval_request", payloadKey: "approvalRequestId" };
const refund: Link = { type: "refund", payloadKey: "refundId" };
const reconciliation: Link = { type: "reconciliation", payloadKey: "reconciliationId" };
const pool: Link = { type: "investment_pool", payloadKey: "poolId" };
const commission: Link = { type: "commission", payloadKey: "commissionId" };
const agentLink: Link = { type: "agent", payloadKey: "agentId" };
const note: Link = { type: "note", payloadKey: "noteId" };
const packageLink: Link = { type: "package", payloadKey: "packageId" };
const projectLink: Link = { type: "project", payloadKey: "projectId" };

export const NOTIFICATION_RULES: Record<NotificationEventType, NotificationRule> = {
  // --- Investor updates (in-app; investorEmailed ones also by email, which the investor may turn off) ---
  "kyc.submitted": investorUpdate("KYC submission received", "We have received your KYC submission. You will see the outcome here.", kyc),
  "kyc.approved": investorEmailed("KYC approved", "Your KYC application has been approved. You can now continue to invest.", kyc),
  "kyc.rejected": investorEmailed("KYC not approved", "Your KYC application was not approved. Open your KYC page for details.", kyc),
  "kyc.more_info_requested": investorEmailed("More information needed", "We need some additional information to continue reviewing your KYC application.", kyc),
  "kyc.document_expiring": investorUpdate("A document on your profile is about to expire", "A document on your profile is about to expire. Open your KYC page to see which one.", kyc),
  "kyc.document_requested": investorEmailed("We need an updated document", "We need an updated document from you. Open your KYC page to see which one and upload it.", kyc),
  "kyc.document_request_rejected": investorEmailed("Your document could not be accepted", "A document you uploaded could not be accepted. Open your KYC page to see why and upload another.", kyc),
  "kyc.document_expired": investorUpdate("A document on your profile has expired", "A document on your profile has expired. Open your KYC page to see which one.", kyc),
  "investment.agreement_signed": investorUpdate("Agreement signed", "Your investment agreement has been signed. Open the investment to see how to send your payment.", investment),
  "investment.funds_received": investorEmailed("Payment received", "We have received a payment for one of your investments.", investment),
  "investment.funding_shortfall": investorEmailed("Action needed on your payment", "A payment we received is less than the amount on your agreement. Open the investment to see what is needed.", investment),
  "investment.payment_reversed": investorUpdate("A payment was returned by the bank", "The bank reversed a payment we had received for one of your investments.", investment),
  "investment.activated": investorEmailed("Investment activated", "One of your investments is now active.", investment),
  "investment.refund_sent": investorUpdate("Refund sent", "A refund for one of your investments has been sent to your bank account.", investment),
  "investment.refund_returned": investorUpdate("A refund came back", "A refund we sent was returned by the bank and nothing reached your account. Please check your bank details.", investment),
  "investor.payout_sent": investorUpdate("Payout on its way", "A payout for one of your investments has been sent to your bank.", investment),
  "investor.payout_paid": investorEmailed("Payout paid", "A payout for one of your investments has been delivered to your bank.", investment),
  "investor.payout_held": investorUpdate("A payout is on hold", "A payout for one of your investments is on hold. Please check your bank details.", investment),
  "investor.maturity_request_declined": investorEmailed("We have answered your maturity request", "We have responded to your request about your maturing investment. Open the investment to see where it stands.", investment),
  "investor.early_exit_decided": investorEmailed("We have answered your early exit request", "We have responded to your early exit request. Open it to read our answer.", investment),
  "investor.reinvestment_ready": investorEmailed("Your reinvestment is ready", "We have agreed the terms of your reinvestment. Open it to continue and sign the new agreement.", investment),
  "investor.withdrawal_sent": investorUpdate("Withdrawal on its way", "A withdrawal from one of your investments has been sent to your bank.", investment),
  "investor.withdrawal_paid": investorEmailed("Withdrawal paid", "A withdrawal from one of your investments has been delivered to your bank.", investment),
  "investor.withdrawal_held": investorUpdate("A withdrawal is on hold", "A withdrawal from one of your investments is on hold. Please check your bank details.", investment),
  "investor.withdrawal_returned": investorUpdate("A withdrawal came back", "A withdrawal we sent was returned by the bank and nothing reached your account. Please check your bank details.", investment),
  "investor.payout_returned": investorUpdate("A payout came back", "A payout we sent was returned by the bank and nothing reached your account. Please check your bank details.", investment),
  "investor.monthly_statement_ready": investorEmailed("Your monthly statement is ready", "Your monthly statement is ready in your documents.", { type: "statement", payloadKey: "statementId" }),
  "investor.monthly_statement_corrected": investorEmailed("A corrected statement is ready", "A corrected monthly statement is ready in your documents. It replaces the earlier one.", { type: "statement", payloadKey: "statementId" }),
  "investor.quarterly_statement_ready": investorEmailed("Your quarterly statement is ready", "A quarterly statement for one of your investments is ready in your documents.", { type: "statement", payloadKey: "statementId" }),
  "investor.annual_statement_ready": investorEmailed("Your annual statement is ready", "An annual statement for one of your investments is ready in your documents.", { type: "statement", payloadKey: "statementId" }),
  "investor.periodic_statement_corrected": investorEmailed("A corrected statement is ready", "A corrected quarterly or annual statement is ready in your documents. It replaces the earlier one.", { type: "statement", payloadKey: "statementId" }),
  "statements.batch_awaiting_approval": adminWork(approval),
  "reports.ready": admin({ type: "report", payloadKey: "reportId" }),
  "reports.failed": admin({ type: "report", payloadKey: "reportId" }),
  "package.update_published": investorUpdate("Package update published", "A new update has been published for a package you hold. Open the package to read it.", packageLink),
  "category.project_update_published": investorUpdate("New project update", "A new update has been posted on a project your investment supports. Open the project to read it.", projectLink),
  "investor.statement_ready": investorUpdate("Statement ready", "A new document is ready in your documents.", { type: "statement", payloadKey: "statementId" }),
  "investor.investment_certificate_ready": investorUpdate("Your investment confirmation is ready", "The confirmation of your investment is ready in your documents.", { type: "statement", payloadKey: "statementId" }),
  "investor.withdrawal_confirmation_ready": investorUpdate("Your withdrawal confirmation is ready", "The confirmation of your withdrawal is ready in your documents.", { type: "statement", payloadKey: "statementId" }),
  "investor.ticket_replied": investorEmailed("New reply on your support request", "We have replied to your support request.", { type: "ticket", payloadKey: "ticketId" }),
  "investor.ticket_resolved": investorUpdate("Support request resolved", "Your support request has been marked as resolved or closed. Open it to see where it stands.", { type: "ticket", payloadKey: "ticketId" }),
  "investor.maturity_notice": investorUpdate("Your investment is approaching maturity", "One of your investments is approaching its maturity date.", investment),
  "investor.account_closure_rejected": investorUpdate("Account closure request not approved", "Your request to close your account was not approved. Open the request to see why.", { type: "account_closure", payloadKey: "requestId" }),

  // --- Investor security / account messages (in-app AND email, always) ---
  "investor.bank_details_changed": investorSecurity("Your bank details changed", "The bank details for your payouts and refunds were changed. If this was not you, contact us straight away."),
  // The account is closed: the holder cannot sign in to a bell, so this one is an email alone.
  "investor.account_closed": { audience: "investor", channels: [EMAIL], email: "security" },

  // --- Admin events (in-app; adminWork also by email at once or in the digest, adminAlert by email at once) ---
  "kyc.case_awaiting_review": adminWork(kyc),
  "kyc.documents_expiring": admin(kyc),
  "kyc.documents_expired": admin(kyc),
  "kyc.document_request_submitted": adminWork(kyc),
  "kyc.second_approval_needed": adminWork(approval),
  "kyc.rescreen_required": adminWork(kyc),
  "payments.deposit_reversed_after_activation": adminAlert(reconciliation),
  "investment.payment_declared": adminWork(investment),
  "bank_details.changed": adminAlert(),
  "package.terms_changed": adminAlert(),
  "investment.awaiting_activation": adminWork(approval),
  "payments.funding_shortfall": admin(investment),
  "payments.deposit_unmatched": adminWork(reconciliation),
  "payments.deposit_reversed_before_activation": admin(investment),
  "payments.refund_awaiting_approval": adminWork(approval),
  "payments.refund_failed": adminAlert(refund),
  "payments.refund_returned": adminAlert(refund),
  "payments.deposit_reversed_after_refund": adminAlert(reconciliation),
  "payments.overpayment_held": admin(investment),
  "payments.stuck_webhook_event": adminAlert(),
  "payments.stuck_payment_without_reconciliation": adminAlert(),
  "payments.stuck_applied_without_posting": adminAlert(),
  "payments.stuck_unmatched_without_hold": adminAlert(),
  "payments.stuck_reversal_before_deposit": adminAlert(),
  "payments.stuck_profit_period": adminAlert(),
  "returns.profit_periods_due": adminWork(),
  "returns.profit_periods_due_reminder": adminWork(),
  "payments.reverse_deposit_missing_here": adminAlert(),
  "payments.reverse_deposit_differs": adminAlert(),
  "payments.reverse_deposit_missing_there": adminAlert(),
  "payments.reverse_transfer_differs": adminAlert(),
  "payments.reverse_transfer_missing_there": adminAlert(),
  "payments.reverse_transfer_slow": adminAlert(),
  "approvals.request_raised": adminWork(approval),
  "approvals.request_approved": admin(approval),
  "approvals.request_rejected": admin(approval),
  "approvals.request_withdrawn": admin(approval),
  "approvals.done_by_super_admin": adminAlert(approval),
  "payments.payout_failed": adminAlert(),
  "payments.withdrawal_failed": adminAlert(),
  "payments.withdrawal_returned": adminAlert(),
  "payments.payout_returned": adminAlert(),
  "payments.payouts_held": admin(),
  "payments.payout_minimum_changed": adminAlert(),
  "payments.payout_sending_changed": adminAlert(),
  "payments.outbound_rail_changed": adminAlert(),
  "payments.reverse_transfer_event_mismatch": adminAlert(),
  "payments.bank_details_refused": admin(),
  "investors.bank_details_changed": adminWork(),
  "account.closure_requested": adminWork({ type: "account_closure", payloadKey: "requestId" }),
  "maturity.approaching": admin(investment),
  "maturity.request_received": adminWork(investment),
  "early_exit.requested": adminWork(investment),
  "pools.awaiting_activation": adminWork(approval),
  "pools.member_left": admin(pool),
  "payments.pooled_investment_unassigned": admin(investment),
  "payments.pooled_investments_waiting": admin(),
  "pools.stuck_without_request": admin(pool),
  "maturity.reinvestment_ready_to_fund": admin(investment),
  "tickets.created": adminWork({ type: "ticket", payloadKey: "ticketId" }),
  "tickets.investor_replied": adminWork({ type: "ticket", payloadKey: "ticketId" }),
  "tickets.assigned": adminWork({ type: "ticket", payloadKey: "ticketId" }),

  // --- Agents (in-app only, except the one security message) ---
  "agent.investor_linked": agentUpdate("A new investor is linked to you", "An investor has been linked to you. Open My Investors to see them."),
  "agent.commission_recorded": agentUpdate("Commission recorded", "A commission has been recorded for one of your investors' investments.", commission),
  "agent.commission_sent": agentUpdate("Commission on its way", "A commission payment has been sent to your bank.", commission),
  "agent.commission_paid": agentUpdate("Commission paid", "A commission payment has been delivered to your bank.", commission),
  "agent.commission_held": agentUpdate("A commission payment is on hold", "A commission payment is on hold. Please check your bank details.", commission),
  "agent.commission_returned": agentUpdate("A commission payment came back", "A commission payment we sent was returned by the bank and nothing reached your account. Please check your bank details.", commission),
  "agent.commission_clawed_back": agentUpdate("A commission was taken back", "A commission was taken back because an investment ended early. Open it to see why.", commission),
  "agent.debt_opened": agentUpdate("An amount is owed back", "A commission already paid to you has been taken back. It will be deducted from your later commission payments.", commission),
  "agent.lapsed": agentUpdate("Your agent account has lapsed", `Your agent account has lapsed. No new investors can be linked to you and no new commission is recorded until ${BRAND.company} reinstates it.`),
  "agent.reinstated": agentUpdate("Your agent account is reinstated", "Your agent account has been reinstated."),
  // The bell only, never an email, and never the note's own text: the agent opens the note to read it.
  "agent.reminder_due": agentUpdate("A reminder is due today", "One of your notes has a reminder for today. Open it to see what you wrote.", note),
  "agent.licence_expiring": agentUpdate("Your licence is close to expiring", `Your licence is close to its expiry date. Send your renewal to ${BRAND.company} so your account is not lapsed.`),
  "agent.bank_details_changed": agentSecurity("Your bank details changed", "The bank details for your commission payments were changed. If this was not you, contact us straight away."),

  // --- Admin events about agents and commissions (in-app; the alerts also by email) ---
  "agents.licence_expiring": admin(agentLink),
  "agents.agent_lapsed": admin(agentLink),
  "commissions.payment_failed": adminAlert(),
  "commissions.payment_returned": adminAlert(),
  "commissions.payments_held": admin(),
  "commissions.debt_opened": admin(commission),
  "commissions.settings_changed": adminAlert(),
  "commissions.tiers_changed": adminAlert(),
  "commissions.share_negative": adminAlert(),
};

export const NOTIFICATION_EVENT_CHANNELS: Record<NotificationEventType, NotificationChannel[]> = Object.fromEntries(
  Object.entries(NOTIFICATION_RULES).map(([type, rule]) => [type, rule.channels]),
) as Record<NotificationEventType, NotificationChannel[]>;

export function ruleFor(type: string): NotificationRule | undefined {
  return (NOTIFICATION_RULES as Record<string, NotificationRule | undefined>)[type];
}

/** Every event type whose rule lists the bell for `audience`: what a bell list may show. */
export function inAppTypesFor(audience: NotificationAudience): string[] {
  return Object.entries(NOTIFICATION_RULES)
    .filter(([, rule]) => rule.audience === audience && rule.channels.includes(IN_APP))
    .map(([type]) => type);
}

/** Why an event is emailed (null: it is not). */
export function emailKindFor(type: string): EmailKind | null {
  return ruleFor(type)?.email ?? null;
}

/** Every event type emailed for this reason: what a cap or the digest counts. */
export function emailTypesOfKind(kind: EmailKind): string[] {
  return Object.entries(NOTIFICATION_RULES)
    .filter(([, rule]) => rule.email === kind)
    .map(([type]) => type);
}
