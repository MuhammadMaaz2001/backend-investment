import type { RefundStatus } from "../generated/prisma/client";
import { BRAND } from "./brand";

export const USER_STATUS = ["active", "inactive", "pending_kyc", "suspended", "closed"] as const;

export const ROLES = [
  "investor",
  "premium_investor",
  "agent",
  "admin",
  "finance_admin",
  "compliance_admin",
  "super_admin",
] as const;

export const DEFAULT_REGISTER_ROLE: Role = "investor";

// The admin roles. They, and only they, must clear TOTP MFA before receiving tokens (MFA_ROLES; login gate in auth/service.ts)
export const ADMIN_ROLES: readonly Role[] = [
  "admin",
  "finance_admin",
  "compliance_admin",
  "super_admin",
];

// The roles that use the investor-facing API (/investors, /investments, /kyc, /esign, /portfolio, /documents,
// /statements). Every investor router carries roleGuard(INVESTOR_ROLES) as well as the ownership scoping, so an
// admin or agent token is refused outright rather than relying on "has no investor profile".
export const INVESTOR_ROLES: Role[] = ["investor", "premium_investor"];

// Sign-in protection (security/). After this many failed password or MFA attempts an account is locked, first for
// the first duration and, if it fails again after unlocking, for the second (and every later one). The lock lives in
// Redis, so it survives signing in again; a complete successful sign-in clears the count and the level.
export const LOCKOUT_FAILURE_THRESHOLD = 10;
export const LOCKOUT_DURATIONS_SECONDS = [15 * 60, 60 * 60] as const;
// Failures are counted inside this window; the "level" (first or repeat lock) is remembered this long.
export const LOCKOUT_FAILURE_WINDOW_SECONDS = 24 * 60 * 60;
export const LOCKOUT_LEVEL_MEMORY_SECONDS = 24 * 60 * 60;
// A TOTP code is remembered as used for this long (more than the +-1 step window it could be accepted in).
export const TOTP_USED_STEP_TTL_SECONDS = 120;

// A refresh token that comes back within this many seconds of being spent is a browser retrying (two tabs, a double reload, a lost response),
// not a thief: it is answered with the session its rotation produced - the same new refresh token, an access token with the same expiry - and the
// family is left alone (security/refreshTokens.ts). Later, it revokes the family.
export const REFRESH_REUSE_GRACE_SECONDS = 30;

// Admin lifecycle (admins/). The roles a super admin may give an invited admin: never super_admin, which is held by exactly one
// user (users/roles.ts). A set-password link lives this long; an MFA enrolment (from the emailed code to the confirming code)
// this long; an admin gets this many one-time recovery codes.
export const ADMIN_INVITABLE_ROLES = ["admin", "finance_admin", "compliance_admin"] as const;
export const ADMIN_INVITATION_TTL_HOURS = 72;
export const MFA_ENROLLMENT_WINDOW_SECONDS = 15 * 60;
export const MFA_RECOVERY_CODE_COUNT = 10;
// How many accounts the super admin may create with a password (POST /admin/accounts) in an hour: each one emails a password to an address they typed.
export const ACCOUNT_CREATIONS_PER_HOUR = 20;
// An account in one of these statuses cannot sign in, refresh a session or reset its password; "inactive" is how an admin is deactivated
// and "closed" is an investor's account an administrator closed at the holder's request (account-closure/).
export const SIGN_IN_BLOCKED_STATUSES: readonly string[] = ["suspended", "inactive", "closed"];

// Step-up for the super admin's direct money actions (security/stepUp.ts): a fresh authenticator code sent in this header.
export const STEP_UP_HEADER = "x-step-up-code";
// A per-day ceiling (USD) on what the super admin may move directly. PENDING A MANAGEMENT DECISION: null = no ceiling, which is
// how it ships. Set a decimal string (e.g. "250000.00") to enforce it; approvals/stepUp.ts's assertWithinDirectDailyCap reads it.
export const SUPER_ADMIN_DIRECT_DAILY_CAP_USD: string | null = null;

// Issuer label embedded in the otpauth:// URI (lib/totp.ts) — what an authenticator app shows
// as the account's "organization" next to the admin's email.
export const MFA_ISSUER = BRAND.name;

// Account closure (accountClosure/): who decides a request, how many an investor may make in a day, and which investment statuses count as
// finished (a draft never held anything; the others ended without a standing obligation). Anything else, including `matured` until its
// principal is settled (Slice 5), is a reason the account cannot yet be closed.
export const ACCOUNT_CLOSURE_ADMIN_ROLES: Role[] = ["admin", "super_admin"];
export const ACCOUNT_CLOSURE_MAX_REQUESTS_PER_DAY = 3;
export const ACCOUNT_CLOSURE_REASON_MAX = 1000;
export const INVESTMENT_STATUSES_NOT_BLOCKING_CLOSURE = ["draft", "cancelled", "funding_reversed", "withdrawn"] as const;

// Support tickets (tickets/). Admin and super admin answer, assign and change status; every other admin role reads only.
export const TICKET_ADMIN_ROLES: Role[] = ["admin", "super_admin"];
export const TICKET_MAX_NEW_PER_DAY = 10;
export const TICKET_MAX_INVESTOR_REPLIES_PER_HOUR = 30;
export const TICKET_MAX_ATTACHMENTS = 5;
export const TICKET_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024; // 10MB, same as KYC
export const TICKET_SUBJECT_MAX = 200;
export const TICKET_MESSAGE_MAX = 5000;

// Audit log viewer (auditLogs/): admin and super admin read it; finance and compliance admins do not. An export stops at this many rows
// (the newest) and says so in its response headers, so a spreadsheet is never silently incomplete.
export const AUDIT_LOG_ADMIN_ROLES: Role[] = ["admin", "super_admin"];
export const AUDIT_LOG_EXPORT_MAX_ROWS = 10000;

// Pooled investments (pools/). An investor under a package's minimum accepts the platform-wide pooling disclaimer, and payments admins group
// 2-3 such investments of one package into a pool (4 only by the super admin). The pool's total must reach the larger of POOL_MIN_TOTAL_USD and
// the package's own minimum. The settings below are the defaults; an admin changes the last four in the pooling settings (pooling_settings).
export const POOL_MANAGE_ROLES: Role[] = ["finance_admin", "admin", "super_admin"];
export const POOL_SETTINGS_ROLES: Role[] = ["admin", "super_admin"];
export const POOL_MIN_TOTAL_USD = "50000.00";
export const POOL_MIN_MEMBERS = 2;
export const POOL_MAX_MEMBERS = 3;
export const POOL_MAX_MEMBERS_SUPER_ADMIN = 4;
export const POOL_MIN_MEMBER_AMOUNT_DEFAULT = "1000.00";
export const POOL_WAITING_ALERT_AFTER_DAYS_DEFAULT = 14;
export const POOL_WAITING_ALERT_REPEAT_DAYS_DEFAULT = 7;
export const POOL_REASON_MAX = 1000;
export const POOL_CHECK_INTERVAL_MS = 5 * 60 * 1000;
// Both legal disclaimers (a package's and the pooling one): the author-facing limit is VISIBLE text (tags and entities stripped, as the
// blank check reads it); the HTML cap is only a safety ceiling on what is stored. The body parser allows this much on exactly these routes (lib/largeBody.ts).
export const DISCLAIMER_MAX_VISIBLE_CHARS = 50000;
export const DISCLAIMER_MAX_HTML_CHARS = 200000;

// The investor dashboard's "what the company does" panel (dashboard/overview*): written by an admin or the super admin, read by every investor.
// Its image lives under this folder in the bucket; the register step (saving the panel) reads the stored object back and refuses anything
// that is not a small JPEG, PNG or WebP.
export const DASHBOARD_OVERVIEW_EDITOR_ROLES: Role[] = ["admin", "super_admin"];
export const DASHBOARD_OVERVIEW_KEY_PREFIX = "dashboard-overview/";
export const DASHBOARD_OVERVIEW_IMAGE_MIME_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp"];
export const DASHBOARD_OVERVIEW_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10MB
export const DASHBOARD_OVERVIEW_TITLE_MAX = 120;
export const DASHBOARD_OVERVIEW_BODY_MAX_VISIBLE_CHARS = 5000;

// Was duplicated identically in categories/routes.ts, packages/routes.ts and spvs/routes.ts —
// moved here so all three import one list instead of three copies that could drift. Plain
// Role[] (not readonly) so it satisfies roleGuard's `roles: string[]` parameter directly.
export const CATALOG_ROLES: Role[] = ["admin", "super_admin"];

// Permanent delete (deletion/): who may delete a draft package, an unused SPV or category, an unsigned draft investment, a test investor
// account or an agent who never signed in. Deleting an admin account is the super admin's alone (the /admin/admins router).
export const PERMANENT_DELETE_ROLES: Role[] = ["admin", "super_admin"];

// Slice 3, 6.7 "Airwallex inbound" — who can see/act on the reconciliation admin screen. A
// judgment call, not specified by the task either way: finance-focused (excludes
// compliance_admin, which this codebase otherwise reserves for KYC), same shape as
// CATALOG_ROLES/ADMIN_ROLES.
export const PAYMENTS_ADMIN_ROLES: Role[] = ["finance_admin", "admin", "super_admin"];

// Compliance (KYC/KYB): the queue and case pages, decisions, screening, risk overrides, document verification and expiry dates, releasing a
// compliance hold, the document expiry alerts and the KYC/KYB compliance report. The admin role has full compliance access alongside the
// compliance admin and the super admin. A High-risk case needs two different people from this list (kyc/twoPerson.ts). The ONE list.
export const COMPLIANCE_ROLES: Role[] = ["compliance_admin", "admin", "super_admin"];

// Refunds (Slice 3, 6.8a): a finance admin, admin or super admin may RAISE one (PAYMENTS_ADMIN_ROLES,
// above); only an admin or super admin may APPROVE it — a finance admin never can. Same list as
// the activation approver rule, kept as its own name so the two can be changed independently. The
// requester can never approve their own whatever their role: that is the approvals framework's own
// rule, not this list's.
export const REFUND_APPROVER_ROLES: Role[] = ["admin", "super_admin"];

// Payouts (Slice 4, 6.3). A finance admin, admin or super admin raises a batch (PAYMENTS_ADMIN_ROLES); only an admin
// or super admin approves it, never its maker. Holds are placed and released by the payments roles and by the
// compliance admin, always with a note. Reading a line is for the same people (a compliance admin sees lines, not batches).
export const PAYOUT_APPROVER_ROLES: Role[] = ["admin", "super_admin"];
export const PAYOUT_HOLD_ROLES: Role[] = ["finance_admin", "admin", "super_admin", "compliance_admin"];
// Changing the minimum payout; the sending switch is the super admin's alone.
export const PAYOUT_SETTINGS_ROLES: Role[] = ["admin", "super_admin"];
// Below this amount (USD) a payout rolls into the next one, unless it is the investment's final payout. The setting
// (payout_settings) overrides it; with no row this is what applies.
export const PAYOUT_MINIMUM_DEFAULT = "50.00";
// The scheduled batch build, every day at this time (UTC).
export const PAYOUT_BATCH_BUILD_CRON_UTC = "0 3 * * *";

// Maturity (maturity/, Slice 5). Admin and super admin send the investor's maturity notice and take the investor's requests forward;
// settlements and withdrawals are raised by the payments roles and approved by admin or super admin (never the maker).
export const MATURITY_ADMIN_ROLES: Role[] = ["admin", "super_admin"];
export const MATURITY_APPROVER_ROLES: Role[] = ["admin", "super_admin"];
// The admins are told this many days before an investment matures, once.
export const MATURITY_ALERT_DAYS = 30;
// A reinvestment is at least this much (USD) - or the package's own minimum, if that is higher.
export const MATURITY_MIN_REINVEST_USD = "50000.00";
// The daily maturity pass, at this time (UTC): before the 03:00 payout build, so a matured investment's final payout is built the same night.
export const MATURITY_JOB_CRON_UTC = "30 1 * * *";

// Two-factor sign-in is mandatory for the admin roles alone. An agent signs in with a password only (management's decision): a secret an agent
// set up earlier stays stored and is never asked for.
export const MFA_ROLES: readonly Role[] = [...ADMIN_ROLES];
// Agents and commissions (agents/, commissions/, Slice 6). Agent accounts are invited and managed by admin or super admin (or created with a
// password by the super admin, accounts/); commission batches are raised by the payments roles and approved by admin or super admin (never the
// maker); the tiers and the write-off of an agent's debt are the super admin's alone. The numbers are defaults: commission_settings overrides
// each, a missing row means these.
export const AGENT_ROLES: Role[] = ["agent"];
export const AGENT_ADMIN_ROLES: Role[] = ["admin", "super_admin"];
export const AGENT_READ_ROLES: Role[] = ["admin", "finance_admin", "compliance_admin", "super_admin"];
export const COMMISSION_APPROVER_ROLES: Role[] = ["admin", "super_admin"];
export const COMMISSION_SETTINGS_ROLES: Role[] = ["super_admin"];
export const COMMISSION_TIER_ROLES: Role[] = ["super_admin"];
export const AGENT_REFERRAL_RAISER_ROLES: Role[] = ["admin", "super_admin"];
export const AGENT_REFERRAL_APPROVER_ROLES: Role[] = ["admin", "super_admin"];
// Monthly statements (Slice 7.5): the payments roles read the batches and can raise one again; admin and super admin build, change and discard them and
// are the ones who approve (one approver is enough; the batch is built by the job, so the approver is never its maker). "system" raises a finished batch.
export const STATEMENT_BATCH_READ_ROLES: Role[] = ["finance_admin", "admin", "super_admin"];
export const STATEMENT_BATCH_MANAGE_ROLES: Role[] = ["admin", "super_admin"];
export const STATEMENT_BATCH_RAISER_ROLES: string[] = ["system", "finance_admin", "admin", "super_admin"];
export const STATEMENT_BATCH_APPROVER_ROLES: Role[] = ["admin", "super_admin"];
export const STATEMENT_ANNOUNCE_CHUNK = 500;
/** A follow-up or correction batch is generated while the request waits; more than this and the request is refused. */
export const STATEMENT_FOLLOW_UP_MAX = 200;
export const STATEMENT_CORRECTION_MAX = 50;
/** Quarterly and annual statements: the weekly job builds no week before this Monday (go-live), and makes up at most this many missed weeks. */
export const PERIODIC_STATEMENTS_FIRST_WEEK = "2026-10-19";
export const PERIODIC_STATEMENTS_CATCH_UP_WEEKS = 8;
// Reports (Slice 7.6). Each kind names its own roles (reports/kinds.ts): the money reports these, the KYC/KYB report the compliance roles, the
// audit log export the audit log's own.
export const REPORT_ROLES: Role[] = ["finance_admin", "admin", "super_admin"];
export const KYC_REPORT_ROLES: Role[] = COMPLIANCE_ROLES;
export const REPORT_REQUESTS_PER_HOUR = 10;
// How many times one administrator may ask to see a payment's whole destination account in an hour (payments/revealDestination.ts), every attempt counted.
export const DESTINATION_REVEALS_PER_HOUR = 20;
/** Above this many rows in one sheet a report is written as CSV instead of Excel. */
export const REPORT_XLSX_MAX_ROWS = 100_000;
/** Above this many rows in one sheet a report is not made at all: the admin is asked for a shorter period. */
export const REPORT_MAX_ROWS = 1_000_000;
export const REPORT_RANGE_MAX_MONTHS = 12;
// The investor's consent document for a change of agent (agents/consentDocument.ts): the same file types and size as a KYC document.
export const AGENT_REFERRAL_CONSENT_MAX_BYTES = 10 * 1024 * 1024; // 10MB
// A manual ledger correction (ledger/corrections/): who raises and who decides one, the supporting document's limits, and how long its link works.
export const LEDGER_CORRECTION_RAISER_ROLES: Role[] = PAYMENTS_ADMIN_ROLES;
export const LEDGER_CORRECTION_APPROVER_ROLES: Role[] = ["admin", "super_admin"];
export const LEDGER_CORRECTION_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024; // 10MB
export const LEDGER_CORRECTION_DOCUMENT_LINK_SECONDS = 60;
export const LEDGER_CORRECTION_REASON_MIN_LENGTH = 10;
// Historical performance on package pages (packages/performance/): who raises a year's figure, who approves it (never the maker), who changes
// the minimum number of investors (default 5), and the fewest days a partial first year needs.
export const PACKAGE_PERFORMANCE_RAISER_ROLES: Role[] = ["admin", "super_admin"];
export const PACKAGE_PERFORMANCE_APPROVER_ROLES: Role[] = ["admin", "super_admin"];
// The e-sign builder: publishing an agreement template version (esign_template:publish, maker-checker; the super admin may act alone).
export const ESIGN_TEMPLATE_PUBLISH_RAISER_ROLES: Role[] = ["admin", "super_admin"];
export const ESIGN_TEMPLATE_PUBLISH_APPROVER_ROLES: Role[] = ["admin", "super_admin"];
export const PACKAGE_PERFORMANCE_SETTINGS_ROLES: Role[] = ["super_admin"];
export const PACKAGE_PERFORMANCE_MIN_INVESTORS_DEFAULT = 5;
export const PACKAGE_PERFORMANCE_MIN_PARTIAL_YEAR_DAYS = 90;
export const COMMISSION_FLOOR_DEFAULT_USD = "250000.00";
export const COMMISSION_PAYABLE_AFTER_DAYS_DEFAULT = 0;
export const COMMISSION_CLAWBACK_MONTHS_DEFAULT = 12;
export const COMMISSION_MINIMUM_PAYMENT_DEFAULT = "0.00";
export const COMMISSION_LICENCE_ALERT_DAYS_DEFAULT = 30;
export const COMMISSION_REASON_MAX = 1000;
export const AGENT_INVITATION_TTL_HOURS = ADMIN_INVITATION_TTL_HOURS;
// The default tiers, seeded by `npm run db:seed` when none exist: from this amount of an investor's running total under the agent.
export const DEFAULT_COMMISSION_TIERS: readonly { minAmount: string; maxAmount: string | null; rate: string }[] = [
  { minAmount: "250000.00", maxAmount: "500000.00", rate: "2.50" },
  { minAmount: "500000.00", maxAmount: "1000000.00", rate: "3.00" },
  { minAmount: "1000000.00", maxAmount: "3000000.00", rate: "4.00" },
  { minAmount: "3000000.00", maxAmount: "3000000.01", rate: "5.00" },
  { minAmount: "3000000.01", maxAmount: null, rate: "6.00" },
];
// The daily agent pass (licences, capability reviews, links taking effect, clawbacks that waited, the commission batch build), UTC.
export const AGENT_JOB_CRON_UTC = "15 2 * * *";
// KYC/KYB document expiry alerts (kyc/expiryAlerts.ts): the compliance roles and the investor are told this many days before an identity or
// company document on an approved case expires, and again on its expiry date; once each. The daily pass runs at this time (UTC).
export const KYC_DOCUMENT_EXPIRY_ALERT_DAYS = 30;
export const KYC_DOCUMENT_EXPIRY_CRON_UTC = "45 1 * * *";

// Outbound payments (payments/outbound.ts) — how the send of an approved transfer is retried.
// A send whose outcome could not be confirmed (timeout, Airwallex error) is retried automatically
// this many times before it is marked failed for a person; a definite refusal (bad bank details,
// not enough balance) is marked failed at once, since retrying the same request cannot help.
export const OUTBOUND_MAX_SEND_ATTEMPTS = 5;
// One process at a time makes the create call for a payment; a claim older than this is treated
// as abandoned (the process died mid-call) and may be taken over. Safe because the same
// request_id is reused, and Airwallex refuses a second create with it.
export const OUTBOUND_SEND_CLAIM_TTL_MS = 2 * 60 * 1000;
// How often the background sweeper looks for approved transfers still waiting to be sent.
export const OUTBOUND_SWEEP_INTERVAL_MS = 15 * 1000;

// Profit accrual (returns/accrual.ts, jobs/profitAccrual.ts): how often the backstop looks for a published
// period whose accrual has not finished, and how long such a period may sit before the stuck-record check
// tells the payments admins.
export const PROFIT_ACCRUAL_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
export const STUCK_PROFIT_PERIOD_AGE_MS = 15 * 60 * 1000;
// The profit-periods-due reminder (returns/periodsDue.ts): the daily check runs at this time (UTC), after the quarter-end day has passed and
// before the 04:00 digest; the payments admins are told once when a package is first due, and reminded once this many days later.
export const PROFIT_PERIODS_DUE_CRON_UTC = "0 2 * * *";
export const PROFIT_PERIODS_DUE_REMINDER_DAYS = 7;

// How often the stuck-payment-records check runs, and how long a webhook event may sit unfinished
// (`received`/`failed`) before it counts as stuck (payments/stuckRecords.ts). The same figure for both:
// an event a retry has not completed within one check interval needs a person.
export const STUCK_RECORD_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const STUCK_WEBHOOK_EVENT_AGE_MS = 15 * 60 * 1000;

// Reverse reconciliation (payments/reverseReconciliation.ts) — the daily comparison of our records
// with Airwallex's. Runs at this time (UTC) every day.
export const REVERSE_RECONCILIATION_CRON_UTC = "30 2 * * *";
// Deposits are read for this many whole UTC days ending with yesterday, so a missed run heals itself;
// findings are keyed per record, so reading a day twice never adds a second one.
export const REVERSE_RECONCILIATION_LOOKBACK_DAYS = 3;
// A deposit younger than this is not yet judged missing: its webhook may simply still be on its way.
export const REVERSE_DEPOSIT_GRACE_MS = 60 * 60 * 1000;
// An outbound transfer is checked against Airwallex once it has been waiting this long in each state,
// and a transfer still in flight after OUTBOUND_SLOW_AFTER_MS is flagged as slow. A completed one is
// re-checked for OUTBOUND_COMPLETED_RECHECK_MS after it completed: a bank can return a payment weeks later.
export const OUTBOUND_PENDING_CHECK_AFTER_MS = 60 * 60 * 1000;
export const OUTBOUND_SUBMITTED_CHECK_AFTER_MS = 6 * 60 * 60 * 1000;
export const OUTBOUND_SLOW_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOUND_COMPLETED_RECHECK_MS = 30 * 24 * 60 * 60 * 1000;

// Admin dashboard (dashboard/adminService.ts): an investment still waiting for its funds more than this many
// days after the investor signed is listed as a work-queue item (GET /admin/investments?status=pending_funding
// &waitingOverDays=<this>), so finance chases it.
export const AWAITING_FUNDS_ALERT_DAYS = 7;

// Notifications module (src/notifications/) — bounded retry count for a failed email send.
// The dispatch job (src/notifications/dispatch.ts) is authoritative on this via the
// notification row's own `attempts` column (not BullMQ's job.attemptsMade), so it stays
// correct even if the BullMQ job options below ever drift; NOTIFICATION_JOB_ATTEMPTS mirrors
// the same number purely as a redundant safety net at the queue level.
export const NOTIFICATION_MAX_ATTEMPTS = 5;
export const NOTIFICATION_JOB_ATTEMPTS = NOTIFICATION_MAX_ATTEMPTS;
export const NOTIFICATION_JOB_BACKOFF_MS = 2_000;

// Email notifications (October 26 decision; notifications/dispatch.ts, notifications/digest.ts).
// The admins' daily digest: 04:00 UTC (08:00 Dubai, 09:00 Pakistan), at most this many items listed (the rest counted).
export const ADMIN_DIGEST_CRON_UTC = "0 4 * * *";
export const ADMIN_DIGEST_MAX_LINES = 50;
// An investor's update emails in any 24 hours; beyond it the bell alone tells them. Security emails are never capped.
export const INVESTOR_UPDATE_EMAILS_PER_DAY = 10;
// An admin's immediate work emails in any hour; beyond it they wait for the digest. Alerts are never capped.
export const ADMIN_IMMEDIATE_EMAILS_PER_HOUR = 30;
// The same update or work email (same person, event and record) sent again within this window is skipped.
export const EMAIL_DEDUPE_WINDOW_MINUTES = 10;

export const KYC_PROFILE_STATUS = [
  "draft",
  "submitted",
  "under_review",
  "approved",
  "rejected",
  "more_info_requested",
] as const;

export const INVESTMENT_STATUS = [
  "draft",
  "docs_signed",
  "pending_funding",
  "funding_received",
  "funding_shortfall",
  "pending_approval",
  "active",
  "matured",
  "withdrawn",
  "cancelled",
] as const;

export const LEDGER_ACCOUNT_TYPE = [
  "principal",
  "profit_accrued",
  "profit_payable",
  "profit_paid",
  "withdrawable",
  "locked_principal",
  "package_capital",
  "category_allocation",
  "bricketx_share",
  "commission_payable",
  "pending_deposit",
  "pending_withdrawal",
  "manual_adjustment",
  "suspense",
  "bricketx_bank_fee_expense",
  "profit_buffer",
  "payout_advance",
  "bricketx_funding",
] as const;

// Ledger core (Slice 3, 6.6) — ledger_accounts.owner_id is polymorphic and NOT a hard FK (see
// the schema comment); for ownerType="platform" there's no real row to point at (no Platform
// model exists), so every platform-owned account (bricketx_share, suspense, etc.) uses this
// fixed, reserved sentinel UUID instead. Prisma's @default(uuid()) never generates the nil
// UUID, so it can never collide with a real generated id.
export const PLATFORM_LEDGER_OWNER_ID = "00000000-0000-0000-0000-000000000000";

// Slice 3, 6.7 "Airwallex inbound" — the Airwallex webhook raises the "investment:activate"
// approval request the same way an admin's dev/funds-received call does (see investments/
// activation.ts, approvals/service.ts's raiseApprovalRequestInTx), but there is no logged-in
// human behind it. A DIFFERENT reserved sentinel UUID from PLATFORM_LEDGER_OWNER_ID above —
// deliberately not reused, so "the platform's own ledger accounts" and "the automated webhook
// acting as a maker" stay two distinct concepts even though both are fixed placeholder ids.
// approval_requests.maker/checker have no hard FK to users (same as ledger's ownerId), so this
// is safe to reference without a real users row existing for it. "system" is passed as this
// actor's ROLE (a plain string, not one of config/constants.ts's real ROLES — real login/JWT
// issuance never grants it, so an HTTP-authenticated caller can never claim it) alongside this
// id wherever the webhook raises an approval request on its own initiative.
export const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-000000000001";

export const KYC_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB

export const KYC_ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "application/pdf"] as const;

export const S3_PRESIGN_EXPIRY_SECONDS = 300; // 5 minutes

// Investor document downloads (portfolio/documents.ts): the signed link works for this long, then the investor asks again.
export const DOCUMENT_DOWNLOAD_EXPIRY_SECONDS = 60;

// Statements (statements/): how many account statements one investor may generate per hour, and the longest range one may cover.
export const STATEMENT_MAX_REQUESTS_PER_HOUR = 10;
export const STATEMENT_MAX_RANGE_YEARS = 5;
// How often the backstop looks for a paid payout that has no advice yet (jobs/statements.ts).
export const STATEMENT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

// Screening safety net / risk level (see CLAUDE.md) — expected investment amount at or above
// this makes the suggested risk level at least Medium.
export const HIGH_RISK_INVESTMENT_THRESHOLD_USD = 1_000_000;

// Slice 3, 6.9 "Activation" — Slice3 plan decision #3: a single investment of this amount or
// more sets investor_profiles.isPremium. A DIFFERENT concern from
// HIGH_RISK_INVESTMENT_THRESHOLD_USD above (self-declared expected amount at KYC time, driving
// a risk-level suggestion) even though the two happen to share the same number today — kept as
// two named constants so management can move one without silently moving the other.
export const PREMIUM_INVESTOR_THRESHOLD_USD = 1_000_000;

// Slice 3 — short deposits (Slice3 plan open question #5, now resolved by product decision; see
// CLAUDE.md's short-deposit entry). An intermediary bank's charges along the way mean less can
// arrive than an investor committed and signed for. BUSINESS RULE, may change — a named,
// single-place constant: a shortfall of this amount or less is absorbed by the company (the
// investment still deploys the full committed principal); a larger shortfall blocks activation
// for an admin to resolve manually (investments/activation.ts's activateInvestment,
// recordFundsReceived).
export const SHORT_DEPOSIT_ABSORB_LIMIT_USD = 100;

// Slice 3, 6.7 "Airwallex inbound" — reconciliation matching (payments/service.ts's
// classifyAndMatch). A reference that resolves to a real, awaiting-funds investment is still
// refused as an automatic match ("amount_far_off", held in suspense for an admin instead) if the
// amount received is less than this fraction of the investment's committed principal — a
// judgment call, not specified by the task: catches a reference collision/typo (a real deposit
// that happens to type a valid-looking BX-<number> it doesn't actually own) rather than a
// genuine partial/short payment, which the existing SHORT_DEPOSIT_ABSORB_LIMIT_USD/overpayment
// handling downstream already owns for amounts that DO pass this plausibility gate. No upper
// bound — an overpayment of any size is already handled safely at activation (capped at
// principal, excess routed to suspense), so only a wildly LOW amount is treated as implausible
// here. Flagged in CLAUDE.md and the task report as needing product confirmation.
export const RECONCILIATION_MIN_AMOUNT_RATIO = 0.5;

// A refund of an investment's WHOLE payment that is still in flight — shared between
// payments/service.ts's classifyAndMatch (which holds a deposit in suspense instead of topping up)
// and investments/activation.ts's applyShortfallTopUpInTx (a backstop re-check right before a
// shortfall top-up is applied; both run under the investment's row lock). Kept here, not in either module, so the two can't import
// each other (payments/service.ts already imports from investments/activation.ts). Deliberately
// excludes `completed`/`rejected`/`cancelled`: by the time a refund reaches any of those, the
// investment's own status has already moved off `funding_shortfall` (approval itself cancels the
// investment — refunds/service.ts's executeRefundApproval).
export const REFUND_IN_PROGRESS_STATUSES: RefundStatus[] = ["pending_approval", "queued", "sent", "failed"];

// Slice 3, 6.7 — replay protection on the Airwallex webhook's x-timestamp header (confirmed
// live against the sandbox: milliseconds since epoch, a plain numeric string). Generous enough
// to tolerate real network/processing delay without weakening the defense meaningfully — an
// attacker who has captured a valid (signature, timestamp, body) triple can only replay it
// within this window.
export const AIRWALLEX_WEBHOOK_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;

// Slice 2 B7 — package media/document uploads. Separate allowlist+size-limit set from KYC's:
// gallery media includes video (KYC never accepts video), and marketing/data-room assets run
// much larger than KYC ID scans. cover_image (post-spec addition, the package's single
// list/hero showcase image) reuses gallery_image's rules exactly — same asset class, just a
// different slot on the package rather than a gallery.
export const PACKAGE_MEDIA_MAX_SIZE_BYTES: Record<"gallery_image" | "gallery_video" | "document" | "cover_image" | "update_image", number> = {
  gallery_image: 20 * 1024 * 1024, // 20MB
  gallery_video: 500 * 1024 * 1024, // 500MB
  // 25MB -> 100MB: "document" now also accepts Office files (Word/PowerPoint/Excel), not just
  // PDF — a PowerPoint deck with embedded images/video routinely exceeds the old PDF-sized
  // limit. 100MB comfortably covers a real-world investor-facing deck without reopening
  // gallery_video's much larger 500MB allowance (documents aren't meant to carry raw video).
  document: 100 * 1024 * 1024, // 100MB
  cover_image: 20 * 1024 * 1024, // 20MB — same as gallery_image
  update_image: 20 * 1024 * 1024, // 20MB — same as gallery_image
};

export const PACKAGE_MEDIA_ALLOWED_MIME_TYPES: Record<"gallery_image" | "gallery_video" | "document" | "cover_image" | "update_image", readonly string[]> = {
  gallery_image: ["image/jpeg", "image/png", "image/webp"],
  gallery_video: ["video/mp4", "video/quicktime", "video/webm"],
  // "document" (package documents only — gallery/cover/KYC untouched): PDF plus Office
  // formats, both modern OpenXML and legacy binary, so admin-web can upload Word/PowerPoint/
  // Excel files as investor-facing package documents.
  document: [
    "application/pdf",
    // Word
    "application/msword", // .doc
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // .docx
    // PowerPoint
    "application/vnd.ms-powerpoint", // .ppt
    "application/vnd.openxmlformats-officedocument.presentationml.presentation", // .pptx
    // Excel
    "application/vnd.ms-excel", // .xls
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", // .xlsx
  ],
  cover_image: ["image/jpeg", "image/png", "image/webp"], // same as gallery_image
  update_image: ["image/jpeg", "image/png", "image/webp"], // same as gallery_image
};

// Package data room (packages/): FAQs, the updates feed, preview links, internal notes.
export const PACKAGE_FAQ_MAX_COUNT = 50;
export const PACKAGE_FAQ_QUESTION_MAX = 300;
export const PACKAGE_FAQ_ANSWER_HTML_MAX = 10000;
export const PACKAGE_FAQ_ANSWER_TEXT_MAX = 3000;
export const PACKAGE_UPDATE_TITLE_MAX = 200;
export const PACKAGE_UPDATE_BODY_HTML_MAX = 40000;
export const PACKAGE_UPDATE_BODY_TEXT_MAX = 10000;
export const PACKAGE_UPDATE_MAX_IMAGES = 6;

// Category projects (categories/): the category profile, a project's text and media, and the investor's "latest updates" strip. A project
// update's title, body and image limits are the package update's (above). Uploads reuse the package media rules: a cover is a cover image,
// a project's photos and videos are gallery images and videos, an update's pictures are update images.
export const CATEGORY_DESCRIPTION_HTML_MAX = 40000;
export const CATEGORY_DESCRIPTION_TEXT_MAX = 10000;
export const PROJECT_NAME_MAX = 200;
export const PROJECT_CITY_MAX = 100;
export const PROJECT_MAX_MEDIA = 30;
export const PROJECT_LATEST_UPDATES_MAX = 10;
export const CATEGORY_MEDIA_KINDS = ["cover_image", "project_image", "project_video", "update_image"] as const;
export type CategoryMediaKind = (typeof CATEGORY_MEDIA_KINDS)[number];
export const CATEGORY_MEDIA_RULES: Record<CategoryMediaKind, { allowedMimeTypes: readonly string[]; maxBytes: number }> = {
  cover_image: { allowedMimeTypes: PACKAGE_MEDIA_ALLOWED_MIME_TYPES.cover_image, maxBytes: PACKAGE_MEDIA_MAX_SIZE_BYTES.cover_image },
  project_image: { allowedMimeTypes: PACKAGE_MEDIA_ALLOWED_MIME_TYPES.gallery_image, maxBytes: PACKAGE_MEDIA_MAX_SIZE_BYTES.gallery_image },
  project_video: { allowedMimeTypes: PACKAGE_MEDIA_ALLOWED_MIME_TYPES.gallery_video, maxBytes: PACKAGE_MEDIA_MAX_SIZE_BYTES.gallery_video },
  update_image: { allowedMimeTypes: PACKAGE_MEDIA_ALLOWED_MIME_TYPES.update_image, maxBytes: PACKAGE_MEDIA_MAX_SIZE_BYTES.update_image },
};
export const PACKAGE_NOTE_MAX = 5000;
// A preview link lives this long, then stops working (or sooner, when its package is published).
export const PACKAGE_PREVIEW_TTL_MINUTES = 30;
// Header carrying a preview link's token. Never a URL parameter: a URL is logged and shared.
export const PACKAGE_PREVIEW_HEADER = "x-preview-token";
// The investments that count as holding a package: signed through matured. A draft, a cancelled, a withdrawn or a reversed one does not.
export const PACKAGE_HOLDING_STATUSES = ["docs_signed", "pending_funding", "funding_received", "funding_shortfall", "pending_approval", "active", "matured"] as const;

// E-sign (Slice 3, 6.4) — see CLAUDE.md's e-sign entry. Template PDFs are admin-uploaded
// (25MB comfortably covers a multi-page legal agreement); drawn signature PNGs are small,
// canvas-exported images, capped tightly to keep the signing request fast. Countersignature
// scans reuse the same allowlist as package documents (pdf/jpeg/png — a photographed or
// scanned physical copy).
export const ESIGN_TEMPLATE_MAX_SIZE_BYTES = 25 * 1024 * 1024; // 25MB
export const ESIGN_SIGNATURE_MAX_SIZE_BYTES = 2 * 1024 * 1024; // 2MB
export const ESIGN_COUNTERSIGNATURE_MAX_SIZE_BYTES = 25 * 1024 * 1024; // 25MB
export const ESIGN_COUNTERSIGNATURE_ALLOWED_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;

// The one template "family" the invest flow signs today — an admin uploads/activates versions
// under this stable name. A future second agreement type (if ever needed) would just be a
// different name, no code change beyond wherever a name is chosen for that new flow.
export const PRIMARY_AGREEMENT_TEMPLATE_NAME = "master_investment_agreement";

// Everything in this system is USD — the packages, the funding instructions, the ledger, and the
// account an investor's payouts go to. It is a fact about the platform, not something an investor
// chooses, so it is never asked for or stored per investor (see CLAUDE.md's agreement-requirements
// entry); anything that has to show a currency for an investor's own bank account reads this.
export const PLATFORM_CURRENCY = "USD";

// Investor bank details (6.2) - see CLAUDE.md's bank-details entry. A change of details waits for the investor's emailed code (the code's
// lifetime and wrong-guess limit are the OTP_* settings, shared with sign-up).
export const BANK_CHANGE_MAX_REQUESTS_PER_HOUR = 5;
export const BANK_CHANGE_MAX_RESENDS = 3;
// Details saved while Airwallex could not be asked are checked again on this interval.
export const BANK_VALIDATION_RETRY_INTERVAL_MS = 15 * 60 * 1000;
export const BANK_VALIDATION_RETRY_BATCH = 50;

export type UserStatus = (typeof USER_STATUS)[number];
export type Role = (typeof ROLES)[number];
export type KycProfileStatus = (typeof KYC_PROFILE_STATUS)[number];
export type InvestmentStatus = (typeof INVESTMENT_STATUS)[number];
export type LedgerAccountType = (typeof LEDGER_ACCOUNT_TYPE)[number];