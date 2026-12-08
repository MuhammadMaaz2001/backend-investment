import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { POOL_MANAGE_ROLES, POOL_SETTINGS_ROLES } from "../config/constants";
import { largeJsonBody } from "../lib/largeBody";
import * as controller from "./controller";
import {
  addMemberSchema,
  createPoolSchema,
  dissolvePoolSchema,
  listPoolsQuerySchema,
  poolIdParamsSchema,
  poolMemberParamsSchema,
  removeMemberSchema,
  replaceMemberSchema,
  saveDisclaimerSchema,
  savePoolingSettingsSchema,
} from "./schema";

// Mounted at /admin/pools: pool management for the payments roles (finance_admin, admin, super_admin); the pooling settings are written by
// admin and super_admin only (the second roleGuard narrows those routes).
export const poolsAdminRouter = Router();

poolsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(POOL_MANAGE_ROLES));

poolsAdminRouter.get("/", validateQuery(listPoolsQuerySchema), controller.list);
poolsAdminRouter.post("/", validateBody(createPoolSchema), controller.create);

// Before "/:id", or "settings" would be read as an id.
poolsAdminRouter.get("/settings", controller.getSettings);
poolsAdminRouter.put("/settings", roleGuard(POOL_SETTINGS_ROLES), validateBody(savePoolingSettingsSchema), controller.putSettings);
poolsAdminRouter.put("/settings/disclaimer", roleGuard(POOL_SETTINGS_ROLES), largeJsonBody, validateBody(saveDisclaimerSchema), controller.putDisclaimer);

poolsAdminRouter.get("/:id", validateParams(poolIdParamsSchema), controller.get);
poolsAdminRouter.post("/:id/members", validateParams(poolIdParamsSchema), validateBody(addMemberSchema), controller.addMember);
poolsAdminRouter.post("/:id/members/replace", validateParams(poolIdParamsSchema), validateBody(replaceMemberSchema), controller.replaceMember);
poolsAdminRouter.post("/:id/members/:investmentId/remove", validateParams(poolMemberParamsSchema), validateBody(removeMemberSchema), controller.removeMember);
poolsAdminRouter.post("/:id/dissolve", validateParams(poolIdParamsSchema), validateBody(dissolvePoolSchema), controller.dissolve);
poolsAdminRouter.post("/:id/reopen", validateParams(poolIdParamsSchema), controller.reopen);
