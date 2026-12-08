import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { ACCOUNT_CLOSURE_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import { closureIdParamsSchema, listClosuresQuerySchema, rejectClosureSchema } from "./schema";

// Mounted at /admin/account-closures: the queue of investors' requests and the decision. Admin and super admin only.
export const accountClosureAdminRouter = Router();

accountClosureAdminRouter.use(authGuard, liveAdminGuard, roleGuard(ACCOUNT_CLOSURE_ADMIN_ROLES));

accountClosureAdminRouter.get("/", validateQuery(listClosuresQuerySchema), controller.list);
accountClosureAdminRouter.get("/:id", validateParams(closureIdParamsSchema), controller.get);
accountClosureAdminRouter.post("/:id/approve", validateParams(closureIdParamsSchema), controller.approve);
accountClosureAdminRouter.post("/:id/reject", validateParams(closureIdParamsSchema), validateBody(rejectClosureSchema), controller.reject);
