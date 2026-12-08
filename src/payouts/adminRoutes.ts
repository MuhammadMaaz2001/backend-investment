import { NextFunction, Request, Response, Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { PAYMENTS_ADMIN_ROLES, PAYOUT_HOLD_ROLES, PAYOUT_SETTINGS_ROLES } from "../config/constants";
import * as controller from "./adminController";
import {
  holdLineSchema,
  idParamSchema,
  listBatchesQuerySchema,
  listLinesQuerySchema,
  listWaitingQuerySchema,
  raiseBatchSchema,
  releaseLineSchema,
  requeueLineSchema,
  setMinimumPayoutSchema,
  setSendingSchema,
} from "./adminSchema";

// Payouts — mounted at /admin/payouts in app.ts. ADMIN ONLY (never an investor or agent).
//  - batches, building, raising, the waiting list, retrying and requeueing a failed line: finance_admin | admin | super_admin.
//  - reading a line, holding it and releasing a hold: those three and compliance_admin (always with a note, audited).
//  - the minimum payout: admin | super_admin. The sending switch: super_admin alone.
//  - APPROVING a batch is not here: it is the generic POST /admin/approvals/:id/approve, where only admin | super_admin
//    (never the maker; the super admin acts directly) may decide it, enforced by the approvals framework.
// Static paths come before /:id.

const emptyBodyIsFine = (req: Request, _res: Response, next: NextFunction) => {
  if (req.body === undefined) req.body = {};
  next();
};

export const payoutsAdminRouter = Router();
payoutsAdminRouter.use(authGuard, liveAdminGuard);

const payments = roleGuard(PAYMENTS_ADMIN_ROLES);
const holders = roleGuard(PAYOUT_HOLD_ROLES);

payoutsAdminRouter.get("/settings", payments, controller.getSettings);
payoutsAdminRouter.patch("/settings/minimum", roleGuard(PAYOUT_SETTINGS_ROLES), validateBody(setMinimumPayoutSchema), controller.setMinimum);
payoutsAdminRouter.put("/settings/sending", roleGuard(["super_admin"]), validateBody(setSendingSchema), controller.setSending);

payoutsAdminRouter.post("/batches/build", payments, controller.buildNow);
payoutsAdminRouter.get("/batches", payments, validateQuery(listBatchesQuerySchema), controller.listBatches);
payoutsAdminRouter.get("/batches/:id", payments, validateParams(idParamSchema), controller.getBatch);
payoutsAdminRouter.post("/batches/:id/raise", payments, validateParams(idParamSchema), emptyBodyIsFine, validateBody(raiseBatchSchema), controller.raise);

payoutsAdminRouter.get("/waiting", payments, validateQuery(listWaitingQuerySchema), controller.listWaiting);

payoutsAdminRouter.get("/", holders, validateQuery(listLinesQuerySchema), controller.listLines);
payoutsAdminRouter.get("/:id", holders, validateParams(idParamSchema), controller.getLine);
payoutsAdminRouter.post("/:id/hold", holders, validateParams(idParamSchema), validateBody(holdLineSchema), controller.holdLine);
payoutsAdminRouter.post("/:id/release", holders, validateParams(idParamSchema), validateBody(releaseLineSchema), controller.releaseLine);
payoutsAdminRouter.post("/:id/retry", payments, validateParams(idParamSchema), controller.retryLine);
payoutsAdminRouter.post("/:id/requeue", payments, validateParams(idParamSchema), validateBody(requeueLineSchema), controller.requeueLine);
