import { Request, RequestHandler } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./inAppService";
import * as preferences from "./preferences";
import { unsubscribeByToken } from "./unsubscribe";
import { NotificationAudience } from "./rules";
import type { AdminPreferencesInput, InvestorPreferencesInput, ListNotificationsQuery } from "./schema";

// One controller for both bells: the investor portal's (`/notifications`) and the admin portal's (`/admin/notifications`). The
// audience is fixed by the router that mounts it, never read from the request.
export function bellController(audience: NotificationAudience) {
  const idOf = (req: Request) => (req.validated!.params as { id: string }).id;

  const list: RequestHandler = async (req, res) => {
    res.status(200).json(await service.listNotifications(req.user!.sub, audience, req.validated!.query as ListNotificationsQuery));
  };
  const unread: RequestHandler = async (req, res) => {
    res.status(200).json({ unreadCount: await service.unreadCount(req.user!.sub, audience) });
  };
  const markRead: RequestHandler = async (req, res) => {
    res.status(200).json(await service.markRead(auditContextOf(req), audience, idOf(req)));
  };
  const markAllRead: RequestHandler = async (req, res) => {
    res.status(200).json(await service.markAllRead(auditContextOf(req), audience));
  };
  return { list, unread, markRead, markAllRead };
}

// Email settings: the session's own, never anyone named in the request.
export const investorPreferencesController: { get: RequestHandler; update: RequestHandler } = {
  get: async (req, res) => {
    res.status(200).json(await preferences.getInvestorPreferences(req.user!.sub));
  },
  update: async (req, res) => {
    res.status(200).json(await preferences.setInvestorPreferences(auditContextOf(req), req.body as InvestorPreferencesInput));
  },
};

export const adminPreferencesController: { get: RequestHandler; update: RequestHandler } = {
  get: async (req, res) => {
    res.status(200).json(await preferences.getAdminPreferences(req.user!.sub));
  },
  update: async (req, res) => {
    res.status(200).json(await preferences.setAdminPreferences(auditContextOf(req), req.body as AdminPreferencesInput));
  },
};

// The "stop these update emails" link: always 204, so the answer says nothing about the token or any account.
export const unsubscribeController: { fromPage: RequestHandler; oneClick: RequestHandler } = {
  fromPage: async (req, res) => {
    await unsubscribeByToken((req.body as { token: string }).token, req.ip);
    res.status(204).end();
  },
  oneClick: async (req, res) => {
    await unsubscribeByToken((req.validated!.query as { token: string }).token, req.ip);
    res.status(204).end();
  },
};
