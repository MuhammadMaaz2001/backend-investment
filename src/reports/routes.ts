import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { REPORT_ACCESS_ROLES } from "./kinds";
import * as controller from "./controller";
import { listReportsQuerySchema, reportFileParamSchema, reportIdParamSchema, requestReportSchema } from "./schema";

// Reports - mounted at /admin/reports. The router lets in everyone who may read at least one kind; each endpoint then holds the viewer to that
// kind's own roles (reports/kinds.ts). Nothing is written by asking except a new report and its audit entry.
export const reportsAdminRouter = Router();

reportsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(REPORT_ACCESS_ROLES));

reportsAdminRouter.get("/kinds", controller.kinds);
reportsAdminRouter.get("/", validateQuery(listReportsQuerySchema), controller.list);
reportsAdminRouter.post("/", validateBody(requestReportSchema), controller.request);
reportsAdminRouter.get("/:id", validateParams(reportIdParamSchema), controller.get);
reportsAdminRouter.get("/:id/files/:fileId/download", validateParams(reportFileParamSchema), controller.download);
