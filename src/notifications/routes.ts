import { RequestHandler, Router } from "express";
import type { ZodType } from "zod";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { unsubscribeByIp } from "../security/rateLimits";
import { ADMIN_ROLES, AGENT_ROLES, INVESTOR_ROLES } from "../config/constants";
import { adminPreferencesController, bellController, investorPreferencesController, unsubscribeController } from "./controller";
import { adminPreferencesSchema, investorPreferencesSchema, listNotificationsQuerySchema, notificationIdParamsSchema, unsubscribeBodySchema, unsubscribeQuerySchema } from "./schema";

// The bell: a user's own in-app notifications. Ownership is the session's alone - no route names whose notifications to read.
// The investor portal's and the admin portal's bells are the same four routes behind different guards.
function bellRouter(audience: "investor" | "admin" | "agent", guards: RequestHandler[]) {
  const router = Router();
  const c = bellController(audience);
  router.use(...guards);
  router.get("/", validateQuery(listNotificationsQuerySchema), c.list);
  router.get("/unread-count", c.unread);
  router.post("/read-all", c.markAllRead);
  router.post("/:id/read", validateParams(notificationIdParamsSchema), c.markRead);
  return router;
}

export const notificationsRouter = bellRouter("investor", [authGuard, roleGuard(INVESTOR_ROLES)]);
export const notificationsAgentRouter = bellRouter("agent", [authGuard, liveAdminGuard, roleGuard(AGENT_ROLES)]);
export const notificationsAdminRouter = bellRouter("admin", [authGuard, liveAdminGuard, roleGuard([...ADMIN_ROLES])]);

// Email settings (notifications/preferences.ts): the investor's update-email switch (web and the app), an admin's immediate-or-digest choice.
function preferencesRouter(c: { get: RequestHandler; update: RequestHandler }, schema: ZodType, guards: RequestHandler[]) {
  const router = Router();
  router.use(...guards);
  router.get("/", c.get);
  router.patch("/", validateBody(schema), c.update);
  return router;
}

export const notificationPreferencesRouter = preferencesRouter(investorPreferencesController, investorPreferencesSchema, [authGuard, roleGuard(INVESTOR_ROLES)]);
export const notificationPreferencesAdminRouter = preferencesRouter(adminPreferencesController, adminPreferencesSchema, [authGuard, liveAdminGuard, roleGuard([...ADMIN_ROLES])]);

// Public: the token from an update email is the credential, and it can only turn update emails off. From investor-web's page (JSON body)
// and from a mail client's one-click button (RFC 8058: the token is in the address; the form body carries nothing needed).
export const emailUnsubscribeRouter = Router();
emailUnsubscribeRouter.post("/", unsubscribeByIp, validateBody(unsubscribeBodySchema), unsubscribeController.fromPage);
emailUnsubscribeRouter.post("/one-click", unsubscribeByIp, validateQuery(unsubscribeQuerySchema), unsubscribeController.oneClick);
