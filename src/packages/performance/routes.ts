import { Router } from "express";
import { authGuard } from "../../middleware/authGuard";
import { liveAdminGuard } from "../../middleware/liveAdminGuard";
import { roleGuard } from "../../middleware/roleGuard";
import { validateBody } from "../../middleware/validate";
import { CATALOG_ROLES, PACKAGE_PERFORMANCE_SETTINGS_ROLES } from "../../config/constants";
import * as controller from "./controller";
import { savePerformanceSettingsSchema } from "./schema";

// The platform-wide historical performance setting: read by admin | super_admin, changed by the super admin only. The per-package routes are
// on the admin packages router (/admin/packages/:id/performance) and the investor packages router (/packages/:id/performance).
export const packagePerformanceSettingsRouter = Router();

packagePerformanceSettingsRouter.use(authGuard, liveAdminGuard, roleGuard(CATALOG_ROLES));

packagePerformanceSettingsRouter.get("/settings", controller.getSettings);
packagePerformanceSettingsRouter.put("/settings", roleGuard(PACKAGE_PERFORMANCE_SETTINGS_ROLES), validateBody(savePerformanceSettingsSchema), controller.saveSettings);
