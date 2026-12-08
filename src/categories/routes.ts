import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { CATALOG_ROLES, PERMANENT_DELETE_ROLES } from "../config/constants";
import * as controller from "./controller";
import * as deletion from "../deletion/controller";
import { categoryIdParamSchema, categoryPresignSchema, createCategorySchema, updateCategorySchema } from "./schema";
import {
  categoryProjectParamsSchema,
  categoryProjectUpdateParamsSchema,
  createProjectSchema,
  createProjectUpdateSchema,
  editProjectSchema,
  editProjectUpdateSchema,
  listAdminProjectUpdatesQuerySchema,
} from "./projectSchema";

export const categoriesRouter = Router();

categoriesRouter.use(authGuard, liveAdminGuard, roleGuard(CATALOG_ROLES));

categoriesRouter.get("/", controller.list);
categoriesRouter.post("/", validateBody(createCategorySchema), controller.create);
categoriesRouter.get("/:id", validateParams(categoryIdParamSchema), controller.getOne);
categoriesRouter.patch(
  "/:id",
  validateParams(categoryIdParamSchema),
  validateBody(updateCategorySchema),
  controller.update,
);

// Permanent delete of a category never used (deletion/): what it would do, then the delete itself.
categoriesRouter.get("/:id/deletion", roleGuard(PERMANENT_DELETE_ROLES), validateParams(categoryIdParamSchema), deletion.previewFor("category"));
categoriesRouter.delete("/:id", roleGuard(PERMANENT_DELETE_ROLES), validateParams(categoryIdParamSchema), deletion.deleteFor("category"));

// The category's profile uploads and its projects, each with an updates feed (categories/projects.ts, categories/projectUpdates.ts).
// A project is never deleted: an admin hides it (visible: false).
categoriesRouter.post("/:id/presign", validateParams(categoryIdParamSchema), validateBody(categoryPresignSchema), controller.presign);
categoriesRouter.get("/:id/projects", validateParams(categoryIdParamSchema), controller.listProjects);
categoriesRouter.post("/:id/projects", validateParams(categoryIdParamSchema), validateBody(createProjectSchema), controller.createProject);
categoriesRouter.get("/:id/projects/:projectId", validateParams(categoryProjectParamsSchema), controller.getProject);
categoriesRouter.patch("/:id/projects/:projectId", validateParams(categoryProjectParamsSchema), validateBody(editProjectSchema), controller.editProject);
categoriesRouter.get("/:id/projects/:projectId/updates", validateParams(categoryProjectParamsSchema), validateQuery(listAdminProjectUpdatesQuerySchema), controller.listProjectUpdates);
categoriesRouter.post("/:id/projects/:projectId/updates", validateParams(categoryProjectParamsSchema), validateBody(createProjectUpdateSchema), controller.createProjectUpdate);
categoriesRouter.patch("/:id/projects/:projectId/updates/:updateId", validateParams(categoryProjectUpdateParamsSchema), validateBody(editProjectUpdateSchema), controller.editProjectUpdate);
categoriesRouter.delete("/:id/projects/:projectId/updates/:updateId", validateParams(categoryProjectUpdateParamsSchema), controller.deleteProjectUpdate);
categoriesRouter.post("/:id/projects/:projectId/updates/:updateId/publish", validateParams(categoryProjectUpdateParamsSchema), controller.publishProjectUpdate);
categoriesRouter.post("/:id/projects/:projectId/updates/:updateId/retract", validateParams(categoryProjectUpdateParamsSchema), controller.retractProjectUpdate);
