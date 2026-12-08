import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { MATURITY_ADMIN_ROLES, PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./earlyExitAdminController";
import { decideEarlyExitSchema, earlyExitIdParamsSchema, listEarlyExitsQuerySchema, raiseEarlyExitSettlementSchema } from "./adminSchema";

// Mounted at /admin/early-exits (Slice 5). The payments roles read; the company's decision is admin | super_admin; the deductions are raised by the
// payments roles and approved by admin | super_admin, never the one who raised them (the approval framework's rule).
export const earlyExitsAdminRouter = Router();

earlyExitsAdminRouter.use(authGuard, liveAdminGuard);

earlyExitsAdminRouter.get("/", roleGuard(PAYMENTS_ADMIN_ROLES), validateQuery(listEarlyExitsQuerySchema), controller.list);
earlyExitsAdminRouter.get("/:id", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(earlyExitIdParamsSchema), controller.get);
earlyExitsAdminRouter.post("/:id/decision", roleGuard(MATURITY_ADMIN_ROLES), validateParams(earlyExitIdParamsSchema), validateBody(decideEarlyExitSchema), controller.decide);
earlyExitsAdminRouter.post("/:id/settlement", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(earlyExitIdParamsSchema), validateBody(raiseEarlyExitSettlementSchema), controller.raiseSettlement);
