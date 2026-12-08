import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams } from "../middleware/validate";
import { INVESTOR_ROLES } from "../config/constants";
import * as controller from "./controller";
import { spread as spreadController } from "../portfolio/controller";
import {
  commitInvestmentSchema,
  investmentIdParamSchema,
  updateDraftInvestmentSchema,
} from "./schema";

export const investmentsRouter = Router();

investmentsRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

investmentsRouter.post("/", validateBody(commitInvestmentSchema), controller.commit);
investmentsRouter.get("/", controller.list);
// Before "/:id", or "pooling-disclaimer" would be read as an id.
investmentsRouter.get("/pooling-disclaimer", controller.poolingDisclaimer);
investmentsRouter.get("/:id", validateParams(investmentIdParamSchema), controller.get);
investmentsRouter.patch(
  "/:id",
  validateParams(investmentIdParamSchema),
  validateBody(updateDraftInvestmentSchema),
  controller.update,
);
// Where the investor's money went at activation (the frozen mix and the amounts posted then): see portfolio/service.ts.
investmentsRouter.get("/:id/spread", validateParams(investmentIdParamSchema), spreadController);
investmentsRouter.get(
  "/:id/funding-instructions",
  validateParams(investmentIdParamSchema),
  controller.fundingInstructions,
);
investmentsRouter.get(
  "/:id/payment-instructions",
  validateParams(investmentIdParamSchema),
  controller.paymentInstructions,
);
// No body. Only the investor's own unsigned draft; a repeat answers the same (cancel.ts).
investmentsRouter.post("/:id/cancel", validateParams(investmentIdParamSchema), controller.cancel);
// No body: the only thing being said is "I've sent it". Information only — see paymentSent.ts.
investmentsRouter.post(
  "/:id/payment-sent",
  validateParams(investmentIdParamSchema),
  controller.declarePaymentSent,
);
