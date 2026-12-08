import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateParams, validateQuery } from "../middleware/validate";
import { INVESTOR_ROLES } from "../config/constants";
import * as controller from "./publicController";
import * as dataRoom from "./dataRoomController";
import * as performance from "./performance/controller";
import { listPublishedUpdatesQuerySchema } from "./dataRoomSchema";
import { packageIdParamSchema } from "./schema";

// C. Investor-facing (read-only). Not ownership-scoped — packages aren't owned by any one
// investor — but still requires auth (not fully public), so authGuard only, no roleGuard.
// Every route only ever returns status=published rows, regardless of caller/role.
// The one exception is the updates feed: an investor role is required, and an archived package's updates are
// still shown to the people who hold it (packages/updates.ts).
export const publicPackagesRouter = Router();

publicPackagesRouter.use(authGuard);

publicPackagesRouter.get("/", controller.list);
publicPackagesRouter.get("/:id", validateParams(packageIdParamSchema), controller.getOne);
publicPackagesRouter.get("/:id/updates", roleGuard(INVESTOR_ROLES), validateParams(packageIdParamSchema), validateQuery(listPublishedUpdatesQuerySchema), dataRoom.listPublishedUpdates);
// Historical performance: investor roles only, so an agent (who can read GET /packages/:id) never sees it.
publicPackagesRouter.get("/:id/performance", roleGuard(INVESTOR_ROLES), validateParams(packageIdParamSchema), performance.investorView);
