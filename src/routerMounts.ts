import type { Router } from "express";
import { authRouter } from "./auth/routes";
import { adminsRouter } from "./admins/routes";
import { investorsRouter } from "./investors/routes";
import { investorsAdminRouter } from "./investors/adminRoutes";
import { investmentsRouter } from "./investments/routes";
import { investmentsDevRouter } from "./investments/devRoutes";
import { investmentsAdminRouter } from "./investments/adminRoutes";
import { investmentDocumentsAdminRouter } from "./investments/adminDocumentsRoutes";
import { kycRouter } from "./kyc/routes";
import { documentsRouter } from "./documents/routes";
import { adminComplianceRouter } from "./kyc/adminRoutes";
import { categoriesRouter } from "./categories/routes";
import { investorCategoriesRouter, investorProjectsRouter } from "./categories/investorRoutes";
import { spvsRouter } from "./spvs/routes";
import { packagesRouter } from "./packages/routes";
import { packageOptionsRouter } from "./packages/optionsRoutes";
import { publicPackagesRouter } from "./packages/publicRoutes";
import { packagePreviewRouter } from "./packages/previewRoutes";
import { packagePerformanceSettingsRouter } from "./packages/performance/routes";
import { esignRouter } from "./esign/routes";
import { esignAdminRouter } from "./esign/adminRoutes";
import { approvalsRouter } from "./approvals/routes";
import { paymentsWebhookRouter } from "./payments/routes";
import { paymentsAdminRouter } from "./payments/adminRoutes";
import { ledgerAdminRouter } from "./ledger/adminRoutes";
import { refundsAdminRouter } from "./refunds/adminRoutes";
import { dashboardAdminRouter } from "./dashboard/adminRoutes";
import { profitPeriodsAdminRouter, returnsAdminRouter } from "./returns/adminRoutes";
import { payoutsAdminRouter } from "./payouts/adminRoutes";
import { portfolioRouter, documentsPortalRouter } from "./portfolio/routes";
import { statementsRouter } from "./statements/routes";
import { statementBatchesAdminRouter } from "./statements/adminRoutes";
import { reportsAdminRouter } from "./reports/routes";
import { accountClosureRouter } from "./accountClosure/routes";
import { accountClosureAdminRouter } from "./accountClosure/adminRoutes";
import { overviewAdminRouter, overviewInvestorRouter } from "./dashboard/overviewRoutes";
import {
  emailUnsubscribeRouter,
  notificationPreferencesAdminRouter,
  notificationPreferencesRouter,
  notificationsRouter,
  notificationsAdminRouter,
  notificationsAgentRouter,
} from "./notifications/routes";
import { ticketsRouter } from "./tickets/routes";
import { ticketsAdminRouter } from "./tickets/adminRoutes";
import { maturityAdminRouter } from "./maturity/adminRoutes";
import { maturityInvestorRouter, maturityRequestsRouter } from "./maturity/routes";
import { withdrawalsAdminRouter } from "./withdrawals/adminRoutes";
import { earlyExitsAdminRouter } from "./maturity/earlyExitAdminRoutes";
import { assignableAdminsRouter } from "./admins/assignable";
import { auditLogsAdminRouter } from "./auditLogs/routes";
import { poolsAdminRouter } from "./pools/routes";
import { agentsAdminRouter } from "./agents/adminRoutes";
import { agentPortalRouter } from "./agents/portalRoutes";
import { commissionsAdminRouter } from "./commissions/adminRoutes";
import { accountsAdminRouter } from "./accounts/routes";

/**
 * Every router the app serves and where it is mounted — the single list app.ts mounts from AND the one
 * tests/security/route-inventory.test.ts walks, so a router cannot be mounted without the inventory seeing it.
 */
export interface RouterMount {
  path: string;
  router: Router;
}

/** Mounted BEFORE the JSON body parser: the webhook needs the exact raw bytes its signature was computed over. */
export const WEBHOOK_MOUNT: RouterMount = { path: "/aw-webhook", router: paymentsWebhookRouter };

/**
 * Local-testing routes. Mounted only when `isProduction` is false (app.ts), so in production they do not exist at all —
 * the same 404 as any unknown path — rather than existing and refusing.
 */
export const DEV_ROUTER_MOUNTS: readonly RouterMount[] = [{ path: "/investments", router: investmentsDevRouter }];

export const ROUTER_MOUNTS: readonly RouterMount[] = [
  { path: "/auth", router: authRouter },
  { path: "/investors", router: investorsRouter },
  // Before /admin/admins: that router is the super admin's alone, this list is for every admin role.
  { path: "/admin/admins/assignable", router: assignableAdminsRouter },
  { path: "/admin/admins", router: adminsRouter },
  { path: "/admin/accounts", router: accountsAdminRouter },
  { path: "/admin/investors", router: investorsAdminRouter },
  { path: "/investments", router: investmentsRouter },
  { path: "/investments", router: maturityInvestorRouter },
  { path: "/maturity", router: maturityRequestsRouter },
  // Before investmentsAdminRouter: its own, wider roles (compliance_admin opens a signing certificate).
  { path: "/admin/investments", router: investmentDocumentsAdminRouter },
  { path: "/admin/investments", router: investmentsAdminRouter },
  { path: "/kyc/documents", router: documentsRouter },
  { path: "/kyc", router: kycRouter },
  { path: "/admin/compliance", router: adminComplianceRouter },
  { path: "/admin/categories", router: categoriesRouter },
  { path: "/categories", router: investorCategoriesRouter },
  { path: "/projects", router: investorProjectsRouter },
  { path: "/admin/spvs", router: spvsRouter },
  // Before /admin/packages: that router is admin | super_admin only, this picker list is for the payments roles.
  { path: "/admin/packages/options", router: packageOptionsRouter },
  { path: "/admin/packages", router: packagesRouter },
  { path: "/admin/package-performance", router: packagePerformanceSettingsRouter },
  // Before the signed-in /packages router, which answers every path under it with 401: a preview link is its own credential.
  { path: "/packages", router: packagePreviewRouter },
  { path: "/packages", router: publicPackagesRouter },
  { path: "/esign", router: esignRouter },
  { path: "/admin/esign", router: esignAdminRouter },
  { path: "/admin/approvals", router: approvalsRouter },
  { path: "/admin/payments", router: paymentsAdminRouter },
  { path: "/admin/ledger", router: ledgerAdminRouter },
  { path: "/admin/refunds", router: refundsAdminRouter },
  { path: "/admin/dashboard", router: dashboardAdminRouter },
  { path: "/admin/dashboard/overview", router: overviewAdminRouter },
  { path: "/dashboard", router: overviewInvestorRouter },
  { path: "/admin/profit-periods", router: profitPeriodsAdminRouter },
  { path: "/admin/returns", router: returnsAdminRouter },
  { path: "/admin/payouts", router: payoutsAdminRouter },
  { path: "/portfolio", router: portfolioRouter },
  { path: "/documents", router: documentsPortalRouter },
  { path: "/statements", router: statementsRouter },
  { path: "/admin/statement-batches", router: statementBatchesAdminRouter },
  { path: "/admin/reports", router: reportsAdminRouter },
  { path: "/account-closure", router: accountClosureRouter },
  { path: "/admin/account-closures", router: accountClosureAdminRouter },
  // Public: an update email's signed token is its own credential (kept out of /notifications, an investor-only area).
  { path: "/email/unsubscribe", router: emailUnsubscribeRouter },
  { path: "/notifications/preferences", router: notificationPreferencesRouter },
  { path: "/notifications", router: notificationsRouter },
  { path: "/admin/notifications/preferences", router: notificationPreferencesAdminRouter },
  { path: "/admin/notifications", router: notificationsAdminRouter },
  { path: "/tickets", router: ticketsRouter },
  { path: "/admin/tickets", router: ticketsAdminRouter },
  { path: "/admin/maturity", router: maturityAdminRouter },
  { path: "/admin/withdrawals", router: withdrawalsAdminRouter },
  { path: "/admin/early-exits", router: earlyExitsAdminRouter },
  { path: "/admin/audit-logs", router: auditLogsAdminRouter },
  { path: "/admin/pools", router: poolsAdminRouter },
  { path: "/admin/agents", router: agentsAdminRouter },
  { path: "/admin/commissions", router: commissionsAdminRouter },
  // The bell first: /agent is behind the agent guards and would otherwise be walked first for every path under it.
  { path: "/agent/notifications", router: notificationsAgentRouter },
  { path: "/agent", router: agentPortalRouter },
];
