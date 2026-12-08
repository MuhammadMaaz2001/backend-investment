import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import * as controller from "./adminController";
import { COMPLIANCE_ROLES } from "./adminService";
import {
  changeScreeningResultSchema,
  decisionSchema,
  documentIdParamSchema,
  kycIdParamSchema,
  queueQuerySchema,
  riskLevelOverrideSchema,
  screeningResultIdParamSchema,
  screeningSchema,
  updateDocumentStatusSchema,
} from "./adminSchema";
import { cancelDocumentRequestSchema, createDocumentRequestSchema, documentRequestParamSchema } from "./documentRequestSchema";

export const adminComplianceRouter = Router();

adminComplianceRouter.use(authGuard, liveAdminGuard, roleGuard(COMPLIANCE_ROLES));

adminComplianceRouter.get("/queue", validateQuery(queueQuerySchema), controller.queue);
adminComplianceRouter.get("/:kycId", validateParams(kycIdParamSchema), controller.getCase);
adminComplianceRouter.post(
  "/:kycId/screening",
  validateParams(kycIdParamSchema),
  validateBody(screeningSchema),
  controller.recordScreening,
);
adminComplianceRouter.post(
  "/:kycId/decision",
  validateParams(kycIdParamSchema),
  validateBody(decisionSchema),
  controller.recordDecision,
);
adminComplianceRouter.patch(
  "/:kycId/documents/:documentId",
  validateParams(documentIdParamSchema),
  validateBody(updateDocumentStatusSchema),
  controller.updateDocumentStatus,
);
adminComplianceRouter.patch(
  "/:kycId/screening/:screeningResultId",
  validateParams(screeningResultIdParamSchema),
  validateBody(changeScreeningResultSchema),
  controller.changeScreeningResult,
);
adminComplianceRouter.patch(
  "/:kycId/risk-level",
  validateParams(kycIdParamSchema),
  validateBody(riskLevelOverrideSchema),
  controller.overrideRiskLevel,
);
adminComplianceRouter.post(
  "/:kycId/document-requests",
  validateParams(kycIdParamSchema),
  validateBody(createDocumentRequestSchema),
  controller.createDocumentRequest,
);
adminComplianceRouter.get("/:kycId/document-requests", validateParams(kycIdParamSchema), controller.listDocumentRequests);
adminComplianceRouter.post(
  "/:kycId/document-requests/:requestId/cancel",
  validateParams(documentRequestParamSchema),
  validateBody(cancelDocumentRequestSchema),
  controller.cancelDocumentRequest,
);
