import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody } from "../middleware/validate";
import * as controller from "./controller";
import { createAccountSchema } from "./schema";

// Accounts the super admin creates with a password - mounted at /admin/accounts. The SUPER ADMIN alone (exactly one user, protected by MFA; an
// admin account also needs a fresh code in X-Step-Up-Code). Every route re-reads the account (liveAdminGuard).
export const accountsAdminRouter = Router();

accountsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(["super_admin"]));

accountsAdminRouter.post("/", validateBody(createAccountSchema), controller.create);
