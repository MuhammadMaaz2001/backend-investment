import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams } from "../middleware/validate";
import { INVESTOR_ROLES } from "../config/constants";
import * as controller from "./controller";
import { commitReinvestmentSchema, earlyExitRequestSchema, maturityInvestmentParamsSchema, maturityRequestIdParamsSchema, maturityRequestSchema } from "./schema";

// Mounted at /investments, after the investment routes (Slice 5): the investor's maturity view and their request. Ownership-scoped in the service.
export const maturityInvestorRouter = Router();

maturityInvestorRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

maturityInvestorRouter.get("/:id/maturity", validateParams(maturityInvestmentParamsSchema), controller.get);
maturityInvestorRouter.post("/:id/maturity/request", validateParams(maturityInvestmentParamsSchema), validateBody(maturityRequestSchema), controller.request);
maturityInvestorRouter.post("/:id/maturity/request/cancel", validateParams(maturityInvestmentParamsSchema), controller.cancel);
maturityInvestorRouter.get("/:id/early-exit", validateParams(maturityInvestmentParamsSchema), controller.getEarlyExit);
maturityInvestorRouter.post("/:id/early-exit", validateParams(maturityInvestmentParamsSchema), validateBody(earlyExitRequestSchema), controller.requestEarlyExit);
maturityInvestorRouter.post("/:id/early-exit/cancel", validateParams(maturityInvestmentParamsSchema), controller.cancelEarlyExit);

// Mounted at /maturity: starting the new investment from the terms an administrator has confirmed.
export const maturityRequestsRouter = Router();
maturityRequestsRouter.use(authGuard, roleGuard(INVESTOR_ROLES));
maturityRequestsRouter.post("/requests/:id/commit-reinvestment", validateParams(maturityRequestIdParamsSchema), validateBody(commitReinvestmentSchema), controller.commitReinvestment);
