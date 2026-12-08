import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody } from "../middleware/validate";
import { INVESTOR_ROLES } from "../config/constants";
import * as controller from "./controller";
import { requestClosureSchema } from "./schema";

// The investor's own account-closure request, mounted at /account-closure. Ownership is the session's alone: nothing in a body or URL names an investor.
export const accountClosureRouter = Router();

accountClosureRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

accountClosureRouter.get("/", controller.get);
accountClosureRouter.post("/", validateBody(requestClosureSchema), controller.request);
accountClosureRouter.post("/cancel", controller.cancel);
