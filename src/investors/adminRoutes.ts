import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateParams, validateQuery } from "../middleware/validate";
import { ADMIN_ROLES, PAYMENTS_ADMIN_ROLES, PERMANENT_DELETE_ROLES } from "../config/constants";
import * as bankController from "./bankController";
import * as controller from "./adminController";
import * as deletion from "../deletion/controller";
import { investorIdParamSchema } from "./bank/schema";
import { listInvestorsAdminQuerySchema } from "./adminSchema";

// Mounted at /admin/investors. No admin route writes an investor's details, on purpose: bank details are changed only by the
// investor, with a code sent to their own email. The one write is deleting a test account with no money history (deletion/).
export const investorsAdminRouter = Router();

investorsAdminRouter.use(authGuard, liveAdminGuard);

// The directory and the summary carry what each investor has committed and has deployed, so they are for
// the roles that can already read investments and the ledger (finance_admin | admin | super_admin) - not
// compliance_admin, which sees an investor's KYC case through the compliance queue.
investorsAdminRouter.get("/", roleGuard(PAYMENTS_ADMIN_ROLES), validateQuery(listInvestorsAdminQuerySchema), controller.list);
investorsAdminRouter.get("/:investorId", roleGuard(PAYMENTS_ADMIN_ROLES), validateParams(investorIdParamSchema), controller.getSummary);

investorsAdminRouter.get("/:investorId/bank-account", roleGuard([...ADMIN_ROLES]), validateParams(investorIdParamSchema), bankController.adminGet);

// Permanent delete of a test investor account with no money history (deletion/; admin | super_admin): what it would do, then the delete itself.
investorsAdminRouter.get("/:investorId/deletion", roleGuard(PERMANENT_DELETE_ROLES), validateParams(investorIdParamSchema), deletion.previewFor("investor"));
investorsAdminRouter.delete("/:investorId", roleGuard(PERMANENT_DELETE_ROLES), validateParams(investorIdParamSchema), deletion.deleteFor("investor"));
