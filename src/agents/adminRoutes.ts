import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { AGENT_ADMIN_ROLES, AGENT_READ_ROLES, AGENT_REFERRAL_RAISER_ROLES, PERMANENT_DELETE_ROLES } from "../config/constants";
import * as controller from "./adminController";
import * as deletion from "../deletion/controller";
import {
  agentIdParamSchema,
  consentDocumentPresignSchema,
  inviteAgentSchema,
  lapseAgentSchema,
  linkIdParamSchema,
  listAgentInvestorsQuerySchema,
  listAgentsQuerySchema,
  listLinksQuerySchema,
  reinstateAgentSchema,
  requestLinkSchema,
  setLicenceSchema,
} from "./adminSchema";

// Agents - mounted at /admin/agents. Every admin role may read; admin and super admin invite, deactivate, record the licence, lapse and reinstate
// and ask for a change of agent (which a second admin approves in the Approval Center). Every route re-reads the account (liveAdminGuard).
export const agentsAdminRouter = Router();

agentsAdminRouter.use(authGuard, liveAdminGuard, roleGuard(AGENT_READ_ROLES));

agentsAdminRouter.get("/", validateQuery(listAgentsQuerySchema), controller.list);
agentsAdminRouter.post("/", roleGuard(AGENT_ADMIN_ROLES), validateBody(inviteAgentSchema), controller.invite);

// Before /:id, so "links" is never read as an agent id.
agentsAdminRouter.get("/links", validateQuery(listLinksQuerySchema), controller.listLinks);
agentsAdminRouter.post("/links", roleGuard(AGENT_REFERRAL_RAISER_ROLES), validateBody(requestLinkSchema), controller.requestLink);
// The investor's consent document: uploaded by the administrator who raises the change, opened by an administrator who can raise or approve one.
agentsAdminRouter.post("/links/consent-document/presign", roleGuard(AGENT_REFERRAL_RAISER_ROLES), validateBody(consentDocumentPresignSchema), controller.presignConsent);
agentsAdminRouter.get("/links/:linkId/consent-document", roleGuard(AGENT_REFERRAL_RAISER_ROLES), validateParams(linkIdParamSchema), controller.consentDocument);

agentsAdminRouter.get("/:id", validateParams(agentIdParamSchema), controller.get);
agentsAdminRouter.get("/:id/investors", validateParams(agentIdParamSchema), validateQuery(listAgentInvestorsQuerySchema), controller.investors);
agentsAdminRouter.get("/:id/capability", validateParams(agentIdParamSchema), controller.capability);
agentsAdminRouter.get("/:id/lapse-history", validateParams(agentIdParamSchema), controller.lapseHistory);
agentsAdminRouter.get("/:id/bank-account", validateParams(agentIdParamSchema), controller.bankAccount);
agentsAdminRouter.post("/:id/reinvite", roleGuard(AGENT_ADMIN_ROLES), validateParams(agentIdParamSchema), controller.reinvite);
agentsAdminRouter.post("/:id/deactivate", roleGuard(AGENT_ADMIN_ROLES), validateParams(agentIdParamSchema), controller.deactivate);
agentsAdminRouter.post("/:id/reactivate", roleGuard(AGENT_ADMIN_ROLES), validateParams(agentIdParamSchema), controller.reactivate);
agentsAdminRouter.put("/:id/licence", roleGuard(AGENT_ADMIN_ROLES), validateParams(agentIdParamSchema), validateBody(setLicenceSchema), controller.setLicence);
agentsAdminRouter.post("/:id/lapse", roleGuard(AGENT_ADMIN_ROLES), validateParams(agentIdParamSchema), validateBody(lapseAgentSchema), controller.lapse);
agentsAdminRouter.post("/:id/reinstate", roleGuard(AGENT_ADMIN_ROLES), validateParams(agentIdParamSchema), validateBody(reinstateAgentSchema), controller.reinstate);

// Permanent delete of an agent who never signed in (deletion/): what it would do, then the delete itself.
agentsAdminRouter.get("/:id/deletion", roleGuard(PERMANENT_DELETE_ROLES), validateParams(agentIdParamSchema), deletion.previewFor("agent"));
agentsAdminRouter.delete("/:id", roleGuard(PERMANENT_DELETE_ROLES), validateParams(agentIdParamSchema), deletion.deleteFor("agent"));
