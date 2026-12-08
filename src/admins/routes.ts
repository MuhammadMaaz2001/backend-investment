import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams } from "../middleware/validate";
import * as controller from "./controller";
import * as deletion from "../deletion/controller";
import { adminIdParamSchema, changeAdminRolesSchema, inviteAdminSchema } from "./schema";

// Admin management - mounted at /admin/admins. The SUPER ADMIN alone (exactly one user): no maker-checker, protected by MFA.
// Every route re-reads the account (liveAdminGuard), so a session that has been ended stops here at once.
export const adminsRouter = Router();

adminsRouter.use(authGuard, liveAdminGuard, roleGuard(["super_admin"]));

adminsRouter.get("/", controller.list);
adminsRouter.post("/", validateBody(inviteAdminSchema), controller.invite);
adminsRouter.post("/:id/reinvite", validateParams(adminIdParamSchema), controller.reinvite);
adminsRouter.patch("/:id/roles", validateParams(adminIdParamSchema), validateBody(changeAdminRolesSchema), controller.changeRoles);
adminsRouter.post("/:id/deactivate", validateParams(adminIdParamSchema), controller.deactivate);
adminsRouter.post("/:id/reactivate", validateParams(adminIdParamSchema), controller.reactivate);
adminsRouter.post("/:id/reset-mfa", validateParams(adminIdParamSchema), controller.resetMfa);

// Permanent delete of an admin who never signed in (deletion/; the super admin only, with the step-up code): what it would do, then the delete.
adminsRouter.get("/:id/deletion", validateParams(adminIdParamSchema), deletion.previewFor("admin"));
adminsRouter.delete("/:id", validateParams(adminIdParamSchema), deletion.deleteFor("admin"));
