import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateParams } from "../middleware/validate";
import * as controller from "./adminController";
import { INVESTMENT_DOCUMENT_READ_ROLES } from "./adminDocuments";
import { adminInvestmentDocumentParamSchema, adminInvestmentIdParamSchema } from "./adminSchema";

// The documents written for one investment, mounted at /admin/investments BEFORE investmentsAdminRouter (routerMounts.ts): their roles are
// wider than that router's (compliance_admin opens a signing certificate), and each kind's own roles are checked in the service.
export const investmentDocumentsAdminRouter = Router();

// The guards sit on each route (not router.use) so they run only for these two paths, never in front of investmentsAdminRouter's own routes.
const guards = [authGuard, liveAdminGuard, roleGuard(INVESTMENT_DOCUMENT_READ_ROLES)];

investmentDocumentsAdminRouter.get("/:id/documents", ...guards, validateParams(adminInvestmentIdParamSchema), controller.listDocuments);
investmentDocumentsAdminRouter.get("/:id/documents/:documentId/download", ...guards, validateParams(adminInvestmentDocumentParamSchema), controller.downloadDocument);
