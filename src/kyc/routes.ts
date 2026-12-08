import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { validateBody } from "../middleware/validate";
import * as controller from "./controller";
import {
  basicInfoSchema,
  companySchema,
  individualDetailsSchema,
  investorTypeSchema,
  sourceOfFundsSchema,
  submitSchema,
} from "./schema";
import { roleGuard } from "../middleware/roleGuard";
import { INVESTOR_ROLES } from "../config/constants";

export const kycRouter = Router();

kycRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

kycRouter.get("/me", controller.getMe);
kycRouter.get("/me/document-requests", controller.myDocumentRequests);
kycRouter.patch("/me/basic-info", validateBody(basicInfoSchema), controller.basicInfo);
kycRouter.patch("/me/investor-type", validateBody(investorTypeSchema), controller.investorType);
kycRouter.put("/me/individual-details", validateBody(individualDetailsSchema), controller.individualDetails);
kycRouter.put("/me/company", validateBody(companySchema), controller.company);
kycRouter.put("/me/source-of-funds", validateBody(sourceOfFundsSchema), controller.sourceOfFunds);
kycRouter.post("/me/submit", validateBody(submitSchema), controller.submit);
kycRouter.post("/me/restart", controller.restart);
