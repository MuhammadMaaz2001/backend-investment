import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { COMMISSION_SETTINGS_ROLES, COMMISSION_TIER_ROLES, PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import {
  holdPaymentSchema,
  idParamSchema,
  listAssessmentsQuerySchema,
  listBatchesQuerySchema,
  listCommissionsQuerySchema,
  listDebtsQuerySchema,
  listPaymentsQuerySchema,
  raiseBatchSchema,
  releasePaymentSchema,
  replaceTiersSchema,
  requeuePaymentSchema,
  updateCommissionSettingsSchema,
  writeOffDebtSchema,
} from "./schema";

// Commissions - mounted at /admin/commissions. The payments roles (finance admin, admin, super admin) read everything and raise, hold, release,
// retry and requeue; a batch is approved by admin or super admin in the Approval Center (never the one who raised it); the settings, the tiers
// and a write-off of what an agent owes are the super admin's alone to change (the write-off also needs a fresh authenticator code). A compliance admin sees none of it.
export const commissionsAdminRouter = Router();

commissionsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));

commissionsAdminRouter.get("/settings", controller.getSettings);
commissionsAdminRouter.put("/settings", roleGuard(COMMISSION_SETTINGS_ROLES), validateBody(updateCommissionSettingsSchema), controller.putSettings);
commissionsAdminRouter.get("/tiers", controller.getTiers);
commissionsAdminRouter.put("/tiers", roleGuard(COMMISSION_TIER_ROLES), validateBody(replaceTiersSchema), controller.putTiers);

commissionsAdminRouter.get("/assessments", validateQuery(listAssessmentsQuerySchema), controller.listAssessments);

commissionsAdminRouter.get("/batches", validateQuery(listBatchesQuerySchema), controller.listBatches);
commissionsAdminRouter.post("/batches/build", controller.buildBatch);
commissionsAdminRouter.get("/batches/:id", validateParams(idParamSchema), controller.getBatch);
commissionsAdminRouter.post("/batches/:id/raise", validateParams(idParamSchema), validateBody(raiseBatchSchema), controller.raiseBatch);

commissionsAdminRouter.get("/payments", validateQuery(listPaymentsQuerySchema), controller.listPayments);
commissionsAdminRouter.get("/payments/:id", validateParams(idParamSchema), controller.getPayment);
commissionsAdminRouter.post("/payments/:id/hold", validateParams(idParamSchema), validateBody(holdPaymentSchema), controller.hold);
commissionsAdminRouter.post("/payments/:id/release", validateParams(idParamSchema), validateBody(releasePaymentSchema), controller.release);
commissionsAdminRouter.post("/payments/:id/retry", validateParams(idParamSchema), controller.retry);
commissionsAdminRouter.post("/payments/:id/requeue", validateParams(idParamSchema), validateBody(requeuePaymentSchema), controller.requeue);

commissionsAdminRouter.get("/debts", validateQuery(listDebtsQuerySchema), controller.listDebts);
commissionsAdminRouter.post("/debts/:id/write-off", roleGuard(COMMISSION_TIER_ROLES), validateParams(idParamSchema), validateBody(writeOffDebtSchema), controller.writeOff);

// Last, so "settings", "tiers", "batches" and the rest are never read as a commission id.
commissionsAdminRouter.get("/", validateQuery(listCommissionsQuerySchema), controller.listCommissions);
commissionsAdminRouter.get("/:id", validateParams(idParamSchema), controller.getCommission);
