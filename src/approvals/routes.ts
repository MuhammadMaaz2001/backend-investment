import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { ADMIN_ROLES } from "../config/constants";
import * as controller from "./controller";
import {
  approvalRequestIdParamSchema,
  approveApprovalRequestSchema,
  listApprovalsQuerySchema,
  listDecidedApprovalsQuerySchema,
  listMyApprovalsQuerySchema,
  raiseApprovalRequestSchema,
  rejectApprovalRequestSchema,
  withdrawApprovalRequestSchema,
} from "./schema";

// Slice 3, 6.8 "Maker-checker" — mounted at /admin/approvals in app.ts. Gated at the router
// level by "any admin role" (ADMIN_ROLES, the same broad gate every admin router uses) —
// which specific roles may raise or decide on a GIVEN request is a per-action-type rule
// (registry.ts's raiserRoles/approverRoles), enforced in the service, not here. A
// finance_admin passes this router-level gate the same as any other admin role and is then
// turned away by the service for any action type whose rule excludes them (e.g. approving a
// refund) — see CLAUDE.md.
export const approvalsRouter = Router();

approvalsRouter.use(authGuard, liveAdminGuard, roleGuard(ADMIN_ROLES as unknown as string[]));

approvalsRouter.post("/", validateBody(raiseApprovalRequestSchema), controller.raise);
approvalsRouter.get("/", validateQuery(listApprovalsQuerySchema), controller.listPending);
// Static paths registered BEFORE /:id — otherwise Express would try to match "actions"/"history"
// as an approval request id (and 422 on the uuid check) instead of reaching these.
approvalsRouter.get("/actions", controller.listActions);
approvalsRouter.get("/history", validateQuery(listDecidedApprovalsQuerySchema), controller.history);
approvalsRouter.get("/mine", validateQuery(listMyApprovalsQuerySchema), controller.mine);
approvalsRouter.get("/:id", validateParams(approvalRequestIdParamSchema), controller.getDetail);
approvalsRouter.post(
  "/:id/approve",
  validateParams(approvalRequestIdParamSchema),
  validateBody(approveApprovalRequestSchema),
  controller.approve,
);
approvalsRouter.post(
  "/:id/reject",
  validateParams(approvalRequestIdParamSchema),
  validateBody(rejectApprovalRequestSchema),
  controller.reject,
);
approvalsRouter.post(
  "/:id/withdraw",
  validateParams(approvalRequestIdParamSchema),
  validateBody(withdrawApprovalRequestSchema),
  controller.withdraw,
);
