import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAgentGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { AGENT_ROLES } from "../config/constants";
import { bankChangeIdParamSchema, confirmBankChangeSchema, submitBankAccountChangeSchema } from "../investors/bank/schema";
import * as controller from "./portalController";
import { bankRequirementsQuerySchema, createNoteSchema, idParamSchema, listNotesQuerySchema, listOwnCommissionsQuerySchema, listOwnInvestorsQuerySchema, listOwnPaymentsQuerySchema, updateNoteSchema } from "./portalSchema";

// The agent portal - mounted at /agent. Agents only. Every route re-reads the account (liveAgentGuard) so a deactivated agent is stopped at once,
// and nothing here takes an agent id: the agent is whoever the session says. A foreign investor, commission or note is a 404.
export const agentPortalRouter = Router();

agentPortalRouter.use(authGuard, liveAgentGuard, roleGuard(AGENT_ROLES));

agentPortalRouter.get("/me", controller.me);
agentPortalRouter.get("/dashboard", controller.dashboard);
agentPortalRouter.get("/pipeline", controller.pipeline);
agentPortalRouter.get("/investors", validateQuery(listOwnInvestorsQuerySchema), controller.investors);
agentPortalRouter.get("/investors/:id", validateParams(idParamSchema), controller.investor);
agentPortalRouter.get("/commissions", validateQuery(listOwnCommissionsQuerySchema), controller.commissions);
agentPortalRouter.get("/commissions/:id", validateParams(idParamSchema), controller.commission);
agentPortalRouter.get("/debts", controller.debts);
agentPortalRouter.get("/payments", validateQuery(listOwnPaymentsQuerySchema), controller.payments);
agentPortalRouter.get("/payments/:id", validateParams(idParamSchema), controller.payment);

agentPortalRouter.get("/notes", validateQuery(listNotesQuerySchema), controller.listNotes);
agentPortalRouter.post("/notes", validateBody(createNoteSchema), controller.createNote);
agentPortalRouter.patch("/notes/:id", validateParams(idParamSchema), validateBody(updateNoteSchema), controller.updateNote);
agentPortalRouter.delete("/notes/:id", validateParams(idParamSchema), controller.deleteNote);

agentPortalRouter.get("/bank-account", controller.bankAccount);
agentPortalRouter.get("/bank-account/requirements", validateQuery(bankRequirementsQuerySchema), controller.bankRequirements);
agentPortalRouter.post("/bank-account/changes", validateBody(submitBankAccountChangeSchema), controller.submitBank);
agentPortalRouter.post("/bank-account/changes/:changeId/confirm", validateParams(bankChangeIdParamSchema), validateBody(confirmBankChangeSchema), controller.confirmBank);
agentPortalRouter.post("/bank-account/changes/:changeId/cancel", validateParams(bankChangeIdParamSchema), controller.cancelBank);
agentPortalRouter.post("/bank-account/changes/:changeId/resend", validateParams(bankChangeIdParamSchema), controller.resendBank);
