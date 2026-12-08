import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateParams, validateQuery } from "../middleware/validate";
import { AUDIT_LOG_ADMIN_ROLES } from "../config/constants";
import * as controller from "./controller";
import { auditLogIdParamsSchema, exportAuditLogsQuerySchema, listAuditLogsQuerySchema } from "./schema";

// Mounted at /admin/audit-logs: read-only. Admin and super admin only.
export const auditLogsAdminRouter = Router();

auditLogsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(AUDIT_LOG_ADMIN_ROLES));

auditLogsAdminRouter.get("/", validateQuery(listAuditLogsQuerySchema), controller.list);
// Before "/:id", or "actions" and "export" would be read as ids.
auditLogsAdminRouter.get("/actions", controller.actions);
auditLogsAdminRouter.get("/export", validateQuery(exportAuditLogsQuerySchema), controller.exportCsv);
auditLogsAdminRouter.get("/:id", validateParams(auditLogIdParamsSchema), controller.get);
