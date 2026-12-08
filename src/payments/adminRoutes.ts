import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import * as manual from "./manualController";
import { channelSwitchBodySchema, manualPaidBulkBodySchema, manualPaidSingleBodySchema, manualQueueQuerySchema, manualReturnBodySchema, paymentIdParamSchema, setOutboundRailSchema } from "./manualSchema";
import { listReconciliationsQuerySchema, listReverseFindingsQuerySchema, reconciliationIdParamSchema, resolveReconciliationSchema, unmatchReconciliationSchema } from "./schema";

// Slice 3, 6.7 "Airwallex inbound" — the admin reconciliation screen. Mounted at
// /admin/payments/reconciliations in app.ts.
export const paymentsAdminRouter = Router();

paymentsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));

// Money paid or received by hand (payments/manualPaid.ts) and how outgoing payments are made (payments/channel.ts).
paymentsAdminRouter.get("/settings", manual.getSettings);
paymentsAdminRouter.put("/settings/outbound-rail", roleGuard(["super_admin"]), validateBody(setOutboundRailSchema), manual.setOutboundRail);
paymentsAdminRouter.get("/manual-queue", validateQuery(manualQueueQuerySchema), manual.queue);
paymentsAdminRouter.get("/manual-accounts", manual.accounts);
paymentsAdminRouter.post("/outbound/manual-paid", validateBody(manualPaidBulkBodySchema), manual.manualPaidBulk);
paymentsAdminRouter.post("/outbound/:paymentId/pay-manually", validateParams(paymentIdParamSchema), validateBody(channelSwitchBodySchema), manual.payManually);
paymentsAdminRouter.post("/outbound/:paymentId/reveal-destination", validateParams(paymentIdParamSchema), manual.revealDestination);
paymentsAdminRouter.post("/outbound/:paymentId/use-airwallex", validateParams(paymentIdParamSchema), manual.useAirwallex);
paymentsAdminRouter.post("/outbound/:paymentId/manual-paid", validateParams(paymentIdParamSchema), validateBody(manualPaidSingleBodySchema), manual.manualPaidSingle);
paymentsAdminRouter.post("/outbound/:paymentId/manual-returned", validateParams(paymentIdParamSchema), validateBody(manualReturnBodySchema), manual.manualReturned);

paymentsAdminRouter.get("/stuck-records", controller.stuckRecords);
paymentsAdminRouter.get("/reverse-reconciliation", validateQuery(listReverseFindingsQuerySchema), controller.reverseReconciliation);
paymentsAdminRouter.get("/reconciliations", validateQuery(listReconciliationsQuerySchema), controller.list);
paymentsAdminRouter.get(
  "/reconciliations/:id",
  validateParams(reconciliationIdParamSchema),
  controller.getDetail,
);
paymentsAdminRouter.post(
  "/reconciliations/:id/resolve",
  validateParams(reconciliationIdParamSchema),
  validateBody(resolveReconciliationSchema),
  controller.resolve,
);
paymentsAdminRouter.post(
  "/reconciliations/:id/unmatch",
  validateParams(reconciliationIdParamSchema),
  validateBody(unmatchReconciliationSchema),
  controller.unmatch,
);
