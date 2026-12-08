import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { PAYMENTS_ADMIN_ROLES, PERMANENT_DELETE_ROLES } from "../config/constants";
import * as controller from "./adminController";
import * as manualPayment from "../payments/manualController";
import { investmentIdParamSchema as manualInvestmentIdParamSchema, manualPaymentBodySchema, manualPaymentOptionsQuerySchema } from "../payments/manualSchema";
import * as deletion from "../deletion/controller";
import { investmentReturnsRoutes } from "../returns/adminRoutes";
import { adminInvestmentIdParamSchema, listInvestmentsAdminQuerySchema } from "./adminSchema";

// Admin-facing investment reads — mounted at /admin/investments in app.ts. Role-gated the same
// as the Approval Center's financial actions: finance_admin | admin | super_admin
// (PAYMENTS_ADMIN_ROLES) — NOT compliance_admin, which this codebase reserves for KYC, and not
// a plain investor/agent. Reads only, apart from deleting an unsigned draft (admin | super_admin); money-moving actions on an investment, such as a refund, live in their own modules.
export const investmentsAdminRouter = Router();

investmentsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));

investmentsAdminRouter.get("/", validateQuery(listInvestmentsAdminQuerySchema), controller.list);
investmentsAdminRouter.get("/:id", validateParams(adminInvestmentIdParamSchema), controller.getDetail);
// The returns history (admin only), and the super admin's one write here: supplying a missing ROI range.
// Money that reached the company outside the bank network, recorded by hand (payments/manualPayIn.ts): what stops it and what to pick, then the record.
investmentsAdminRouter.get("/:id/manual-payment/options", validateParams(manualInvestmentIdParamSchema), validateQuery(manualPaymentOptionsQuerySchema), manualPayment.manualPaymentOptions);
investmentsAdminRouter.post("/:id/manual-payment", validateParams(manualInvestmentIdParamSchema), validateBody(manualPaymentBodySchema), manualPayment.manualPayment);
investmentsAdminRouter.get("/:id/returns", ...investmentReturnsRoutes.history);
investmentsAdminRouter.post("/:id/roi-range", ...investmentReturnsRoutes.setRange);
investmentsAdminRouter.get("/:id/agreement/download", validateParams(adminInvestmentIdParamSchema), controller.downloadSignedAgreement);

// Permanent delete of an unsigned draft investment (deletion/; admin | super_admin only): what it would do, then the delete itself.
investmentsAdminRouter.get("/:id/deletion", roleGuard(PERMANENT_DELETE_ROLES), validateParams(adminInvestmentIdParamSchema), deletion.previewFor("investment"));
investmentsAdminRouter.delete("/:id", roleGuard(PERMANENT_DELETE_ROLES), validateParams(adminInvestmentIdParamSchema), deletion.deleteFor("investment"));
