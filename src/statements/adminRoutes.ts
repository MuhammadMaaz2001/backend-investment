import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { STATEMENT_BATCH_MANAGE_ROLES, STATEMENT_BATCH_READ_ROLES } from "../config/constants";
import * as controller from "./adminController";
import { batchIdParamSchema, batchItemParamSchema, buildBatchSchema, correctionsSchema, excludeInvestorSchema, listBatchItemsQuerySchema, listBatchesQuerySchema, regenerateBatchSchema } from "./adminSchema";

// Batches of statements (monthly, and the weekly quarterly and annual ones) - mounted at /admin/statement-batches. The payments roles (finance admin, admin, super admin) read, open a preview and raise
// a batch again after it was changed; admin and super admin build, regenerate, leave an investor out, reopen, discard, follow up and correct. A batch is
// approved in the Approval Center (statement_batch:publish), by one admin or the super admin. Every route re-reads the account (liveAdminGuard).
export const statementBatchesAdminRouter = Router();

statementBatchesAdminRouter.use(authGuard, liveAdminGuard, roleGuard(STATEMENT_BATCH_READ_ROLES));

statementBatchesAdminRouter.get("/", validateQuery(listBatchesQuerySchema), controller.list);
statementBatchesAdminRouter.post("/", roleGuard(STATEMENT_BATCH_MANAGE_ROLES), validateBody(buildBatchSchema), controller.build);
// Before /:id, so "corrections" is never read as a batch id.
statementBatchesAdminRouter.post("/corrections", roleGuard(STATEMENT_BATCH_MANAGE_ROLES), validateBody(correctionsSchema), controller.corrections);

statementBatchesAdminRouter.get("/:id", validateParams(batchIdParamSchema), controller.get);
statementBatchesAdminRouter.get("/:id/items", validateParams(batchIdParamSchema), validateQuery(listBatchItemsQuerySchema), controller.items);
statementBatchesAdminRouter.get("/:id/items/:itemId/download", validateParams(batchItemParamSchema), controller.download);
statementBatchesAdminRouter.post("/:id/regenerate", roleGuard(STATEMENT_BATCH_MANAGE_ROLES), validateParams(batchIdParamSchema), validateBody(regenerateBatchSchema), controller.regenerate);
statementBatchesAdminRouter.post("/:id/exclude", roleGuard(STATEMENT_BATCH_MANAGE_ROLES), validateParams(batchIdParamSchema), validateBody(excludeInvestorSchema), controller.exclude);
statementBatchesAdminRouter.post("/:id/reopen", roleGuard(STATEMENT_BATCH_MANAGE_ROLES), validateParams(batchIdParamSchema), controller.reopen);
statementBatchesAdminRouter.post("/:id/raise", validateParams(batchIdParamSchema), controller.raise);
statementBatchesAdminRouter.post("/:id/discard", roleGuard(STATEMENT_BATCH_MANAGE_ROLES), validateParams(batchIdParamSchema), controller.discard);
statementBatchesAdminRouter.post("/:id/follow-up", roleGuard(STATEMENT_BATCH_MANAGE_ROLES), validateParams(batchIdParamSchema), controller.followUp);
