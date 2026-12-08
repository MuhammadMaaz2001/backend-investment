import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateParams, validateQuery } from "../middleware/validate";
import { INVESTOR_ROLES } from "../config/constants";
import * as controller from "./investorController";
import { categoryIdParamSchema } from "./schema";
import { latestProjectUpdatesQuerySchema, listProjectUpdatesQuerySchema, projectIdParamSchema } from "./projectSchema";

// Where an investor's money works: a category's profile (any investor, for a category on a published package or one they hold) and,
// for the category's holders only, its visible projects and their published updates (categories/holding.ts). Anything else 404s.
export const investorCategoriesRouter = Router();
investorCategoriesRouter.use(authGuard, roleGuard(INVESTOR_ROLES));
investorCategoriesRouter.get("/:id", validateParams(categoryIdParamSchema), controller.getCategory);
investorCategoriesRouter.get("/:id/projects", validateParams(categoryIdParamSchema), controller.listCategoryProjects);

export const investorProjectsRouter = Router();
investorProjectsRouter.use(authGuard, roleGuard(INVESTOR_ROLES));
// Before /:id, whose uuid check would otherwise refuse "updates".
investorProjectsRouter.get("/updates/latest", validateQuery(latestProjectUpdatesQuerySchema), controller.latestProjectUpdates);
investorProjectsRouter.get("/:id", validateParams(projectIdParamSchema), controller.getProject);
investorProjectsRouter.get("/:id/updates", validateParams(projectIdParamSchema), validateQuery(listProjectUpdatesQuerySchema), controller.listProjectUpdates);
