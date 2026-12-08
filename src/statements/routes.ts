import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { validateBody, validateParams } from "../middleware/validate";
import * as controller from "./controller";
import { createStatementSchema, statementIdParamsSchema } from "./schema";
import { roleGuard } from "../middleware/roleGuard";
import { INVESTOR_ROLES } from "../config/constants";

// The investor's own account statements. Ownership is the session's alone: nothing in the body or the URL names an investor.
export const statementsRouter = Router();

statementsRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

statementsRouter.post("/", validateBody(createStatementSchema), controller.create);
statementsRouter.get("/", controller.list);
statementsRouter.get("/:id/download", validateParams(statementIdParamsSchema), controller.download);
