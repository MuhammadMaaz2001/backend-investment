import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import { holdWithdrawalSchema, listWithdrawalsQuerySchema, noteSchema, withdrawalIdParamsSchema } from "./adminSchema";

// Mounted at /admin/withdrawals (Slice 5). The payments roles read and act; approving is the approval framework's (admin | super_admin, never the maker).
// A withdrawal is RAISED from the investment: POST /admin/maturity/investments/:id/withdrawals.
export const withdrawalsAdminRouter = Router();

withdrawalsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));

withdrawalsAdminRouter.get("/", validateQuery(listWithdrawalsQuerySchema), controller.list);
withdrawalsAdminRouter.get("/:id", validateParams(withdrawalIdParamsSchema), controller.get);
withdrawalsAdminRouter.post("/:id/hold", validateParams(withdrawalIdParamsSchema), validateBody(holdWithdrawalSchema), controller.hold);
withdrawalsAdminRouter.post("/:id/release", validateParams(withdrawalIdParamsSchema), validateBody(noteSchema), controller.release);
withdrawalsAdminRouter.post("/:id/retry", validateParams(withdrawalIdParamsSchema), controller.retry);
withdrawalsAdminRouter.post("/:id/cancel", validateParams(withdrawalIdParamsSchema), validateBody(noteSchema), controller.cancel);
