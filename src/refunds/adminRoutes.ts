import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import { cancelRefundSchema, createRefundSchema, listRefundsQuerySchema, previewRefundQuerySchema, refundIdParamSchema } from "./schema";

// Refunds — mounted at /admin/refunds in app.ts. Raising, reading, retrying and cancelling are for
// finance_admin | admin | super_admin. APPROVING is not here: it is the generic
// POST /admin/approvals/:id/approve, where only admin | super_admin (never the requester) may
// decide a refund — enforced by the approvals framework, not by this router.
export const refundsAdminRouter = Router();

refundsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));

refundsAdminRouter.get("/preview", validateQuery(previewRefundQuerySchema), controller.preview);
refundsAdminRouter.post("/", validateBody(createRefundSchema), controller.create);
refundsAdminRouter.get("/", validateQuery(listRefundsQuerySchema), controller.list);
refundsAdminRouter.get("/:id", validateParams(refundIdParamSchema), controller.getDetail);
refundsAdminRouter.post("/:id/retry", validateParams(refundIdParamSchema), controller.retry);
refundsAdminRouter.post("/:id/cancel", validateParams(refundIdParamSchema), validateBody(cancelRefundSchema), controller.cancel);
