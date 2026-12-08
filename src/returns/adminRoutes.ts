import { NextFunction, Request, Response, Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import { createPeriodSchema, investmentIdParamSchema, listPeriodsQuerySchema, nextPeriodQuerySchema, periodIdParamSchema, raisePeriodSchema, reversePeriodSchema, setRoiRangeSchema, updatePeriodSchema } from "./adminSchema";

// The returns engine's admin endpoints. Two routers, both ADMIN ONLY (never an investor, agent or compliance
// admin): profit periods at /admin/profit-periods, and the returns checks at /admin/returns. Drafting, editing,
// previewing and raising are for finance_admin | admin | super_admin (PAYMENTS_ADMIN_ROLES). APPROVING a
// publication or a reversal is not here: it is the generic POST /admin/approvals/:id/approve, where only admin |
// super_admin (never the maker; the super admin acts directly) may decide it - enforced by the framework.

const emptyBodyIsFine = (req: Request, _res: Response, next: NextFunction) => {
  if (req.body === undefined) req.body = {};
  next();
};

export const profitPeriodsAdminRouter = Router();
profitPeriodsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));
profitPeriodsAdminRouter.get("/", validateQuery(listPeriodsQuerySchema), controller.listPeriods);
profitPeriodsAdminRouter.post("/", validateBody(createPeriodSchema), controller.createPeriod);
// Before "/:id", which would otherwise take "next" or "due" as an id.
profitPeriodsAdminRouter.get("/next", validateQuery(nextPeriodQuerySchema), controller.nextPeriod);
profitPeriodsAdminRouter.get("/due", controller.periodsDue);
profitPeriodsAdminRouter.get("/:id", validateParams(periodIdParamSchema), controller.getPeriod);
profitPeriodsAdminRouter.patch("/:id", validateParams(periodIdParamSchema), validateBody(updatePeriodSchema), controller.updatePeriod);
profitPeriodsAdminRouter.delete("/:id", validateParams(periodIdParamSchema), controller.deletePeriod);
profitPeriodsAdminRouter.get("/:id/preview", validateParams(periodIdParamSchema), controller.getPreview);
profitPeriodsAdminRouter.post("/:id/raise", validateParams(periodIdParamSchema), emptyBodyIsFine, validateBody(raisePeriodSchema), controller.raisePeriod);
profitPeriodsAdminRouter.post("/:id/reverse", validateParams(periodIdParamSchema), validateBody(reversePeriodSchema), controller.reversePeriod);

export const returnsAdminRouter = Router();
returnsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));
returnsAdminRouter.get("/balances-check", controller.balancesCheck);

// Mounted on the existing /admin/investments router (investments/adminRoutes.ts).
export const investmentReturnsRoutes = {
  history: [validateParams(investmentIdParamSchema), controller.investmentReturns],
  // Supplying a missing ROI range is for the super admin alone, whatever else the router admits.
  setRange: [roleGuard(["super_admin"]), validateParams(investmentIdParamSchema), validateBody(setRoiRangeSchema), controller.setRoiRange],
} as const;
