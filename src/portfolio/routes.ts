import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { validateParams, validateQuery } from "../middleware/validate";
import * as controller from "./controller";
import { activityQuerySchema, documentIdParamsSchema, transactionsQuerySchema } from "./schema";
import { roleGuard } from "../middleware/roleGuard";
import { INVESTOR_ROLES } from "../config/constants";

// The investor's read model. Every handler starts from the signed-in user; no id in a URL ever names an investor, and an
// id that is not the caller's own is a 404.
export const portfolioRouter = Router();
export const documentsPortalRouter = Router();

portfolioRouter.use(authGuard, roleGuard(INVESTOR_ROLES));
portfolioRouter.get("/", controller.portfolio);
portfolioRouter.get("/activity", validateQuery(activityQuerySchema), controller.activity);
portfolioRouter.get("/transactions", validateQuery(transactionsQuerySchema), controller.transactions);

documentsPortalRouter.use(authGuard, roleGuard(INVESTOR_ROLES));
documentsPortalRouter.get("/", controller.documents);
documentsPortalRouter.get("/:kind/:id/download", validateParams(documentIdParamsSchema), controller.documentDownload);
