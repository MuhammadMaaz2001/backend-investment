import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams } from "../middleware/validate";
import { ADMIN_ROLES } from "../config/constants";
import * as controller from "./controller";
import { investmentIdParamSchema, recordFundsReceivedDevSchema } from "./schema";

/**
 * Local/manual testing entry point, retired as "the" real path by the Airwallex webhook (payments/), which calls
 * activation.ts's recordFundsReceived directly. It lets an admin mark funds as received without any bank deposit, so it
 * is NOT part of the production app at all: app.ts mounts this router only when `isProduction` is false, which means
 * in production the path does not exist (the same 404 as any unknown path), not "exists but refuses".
 *
 * The SPECIFIC roles allowed to raise activation are enforced in the service (investments/activation.ts's raiserRoles,
 * via approvals/service.ts); this router's admin gate is the broad one, as in approvals/routes.ts.
 */
export const investmentsDevRouter = Router();

investmentsDevRouter.post(
  "/:id/dev/funds-received",
  authGuard,
  roleGuard([...ADMIN_ROLES]),
  validateParams(investmentIdParamSchema),
  validateBody(recordFundsReceivedDevSchema),
  controller.devRecordFundsReceived,
);
