import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import * as controller from "./controller";
import * as bankController from "./bankController";
import { updateAgreementProfileSchema } from "./schema";
import { bankChangeIdParamSchema, bankRequirementsQuerySchema, confirmBankChangeSchema, submitBankAccountChangeSchema } from "./bank/schema";
import { INVESTOR_ROLES } from "../config/constants";

export const investorsRouter = Router();

investorsRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

investorsRouter.get("/me/agreement-profile", controller.getAgreementProfile);
investorsRouter.patch(
  "/me/agreement-profile",
  validateBody(updateAgreementProfileSchema),
  controller.updateAgreementProfile,
);

// The payout bank account. Details are never applied by a request alone: a submitted change waits
// for the investor's emailed code (bank/changes.ts).
investorsRouter.get("/me/bank-account", bankController.getOwn);
investorsRouter.get("/me/bank-account/requirements", validateQuery(bankRequirementsQuerySchema), bankController.requirements);
investorsRouter.post("/me/bank-account/changes", validateBody(submitBankAccountChangeSchema), bankController.submit);
investorsRouter.post("/me/bank-account/changes/:changeId/confirm", validateParams(bankChangeIdParamSchema), validateBody(confirmBankChangeSchema), bankController.confirm);
investorsRouter.post("/me/bank-account/changes/:changeId/resend", validateParams(bankChangeIdParamSchema), bankController.resend);
investorsRouter.post("/me/bank-account/changes/:changeId/cancel", validateParams(bankChangeIdParamSchema), bankController.cancel);
