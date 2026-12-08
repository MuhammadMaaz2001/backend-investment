import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./controller";

// GET /admin/packages/options — every package as {id, name, status, isDynamic}, for a picker (a finance admin drafting a profit period).
// Its own router, mounted BEFORE /admin/packages (routerMounts.ts): that router is admin | super_admin only, this list is the payments roles'.
export const packageOptionsRouter = Router();

packageOptionsRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));

packageOptionsRouter.get("/", controller.listOptions);
