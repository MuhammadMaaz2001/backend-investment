import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";

// Mounted at /admin/dashboard. Any admin may open it; what it contains is chosen from the viewer's own
// roles inside the service (a compliance admin gets KYC, a finance admin gets payments and AUM). Read-only.
export const dashboardAdminRouter = Router();

dashboardAdminRouter.use(authGuard, liveAdminGuard, roleGuard([...ADMIN_ROLES]));

dashboardAdminRouter.get("/", controller.get);
// The tiles and charts: each section only for the roles that can act on it (null otherwise). Read-only.
dashboardAdminRouter.get("/stats", controller.stats);
