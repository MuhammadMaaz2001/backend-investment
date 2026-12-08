import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams } from "../middleware/validate";
import { CATALOG_ROLES, PERMANENT_DELETE_ROLES } from "../config/constants";
import * as controller from "./controller";
import * as deletion from "../deletion/controller";
import { createSpvSchema, spvIdParamSchema, updateSpvSchema } from "./schema";

export const spvsRouter = Router();

spvsRouter.use(authGuard, liveAdminGuard, roleGuard(CATALOG_ROLES));

spvsRouter.get("/", controller.list);
spvsRouter.post("/", validateBody(createSpvSchema), controller.create);
spvsRouter.patch(
  "/:id",
  validateParams(spvIdParamSchema),
  validateBody(updateSpvSchema),
  controller.update,
);

// Permanent delete of an SPV never used (deletion/): what it would do, then the delete itself.
spvsRouter.get("/:id/deletion", roleGuard(PERMANENT_DELETE_ROLES), validateParams(spvIdParamSchema), deletion.previewFor("spv"));
spvsRouter.delete("/:id", roleGuard(PERMANENT_DELETE_ROLES), validateParams(spvIdParamSchema), deletion.deleteFor("spv"));
