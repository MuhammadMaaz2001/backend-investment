import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { MATURITY_ADMIN_ROLES, PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import { noteSchema, raiseWithdrawalSchema } from "../withdrawals/adminSchema";
import { confirmPlanSchema, investmentIdParamsSchema, listMaturityQuerySchema, listRequestsQuerySchema, raiseSettlementSchema, reinvestmentParamsSchema, requestIdParamsSchema, settlementIdParamsSchema } from "./adminSchema";

// Mounted at /admin/maturity (Slice 5). Reading is for the payments roles; the investor's notice is sent by admin | super_admin.
export const maturityAdminRouter = Router();

maturityAdminRouter.use(authGuard, liveAdminGuard);

maturityAdminRouter.get("/investments", roleGuard(PAYMENTS_ADMIN_ROLES), validateQuery(listMaturityQuerySchema), controller.list);
maturityAdminRouter.get("/investments/:id", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(investmentIdParamsSchema), controller.getDetail);
maturityAdminRouter.post("/investments/:id/notice", roleGuard(MATURITY_ADMIN_ROLES), validateParams(investmentIdParamsSchema), controller.sendNotice);
maturityAdminRouter.get("/investments/:id/settlement/preview", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(investmentIdParamsSchema), controller.previewSettlement);
// Raising is for the payments roles (finance_admin, admin, super_admin); the approval's own rules decide who may approve (admin | super_admin, never the maker).
maturityAdminRouter.post("/investments/:id/settlement", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(investmentIdParamsSchema), validateBody(raiseSettlementSchema), controller.raiseSettlement);
maturityAdminRouter.get("/settlements/:id", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(settlementIdParamsSchema), controller.getSettlement);
// Raising a withdrawal of a settled investment's principal; the withdrawal itself is then worked at /admin/withdrawals.
maturityAdminRouter.post("/investments/:id/withdrawals", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(investmentIdParamsSchema), validateBody(raiseWithdrawalSchema), controller.raiseWithdrawal);

// Reinvestment: what the investors have asked for, the terms an admin confirms (admin | super_admin: it is a conversation with the investor), and funding the signed
// agreement (raised by the payments roles; approved by admin | super_admin, never the maker).
maturityAdminRouter.get("/requests", roleGuard(PAYMENTS_ADMIN_ROLES), validateQuery(listRequestsQuerySchema), controller.listRequests);
maturityAdminRouter.post("/investments/:id/plan", roleGuard(MATURITY_ADMIN_ROLES), validateParams(investmentIdParamsSchema), validateBody(confirmPlanSchema), controller.confirmPlan);
maturityAdminRouter.post("/requests/:id/decline", roleGuard(MATURITY_ADMIN_ROLES), validateParams(requestIdParamsSchema), validateBody(noteSchema), controller.declineRequest);
maturityAdminRouter.post("/reinvestments/:newInvestmentId/activate", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(reinvestmentParamsSchema), controller.activateReinvestment);
