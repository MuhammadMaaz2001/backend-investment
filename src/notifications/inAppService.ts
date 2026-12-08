import { prisma } from "../lib/prisma";
import { auditLog, AuditContext } from "../lib/auditLog";
import { NotFoundError } from "../errors/AppError";
import { NotificationChannel } from "../generated/prisma/client";
import { inAppTypesFor, NotificationAudience } from "./rules";
import { InAppItem, toInAppItem, withdrawnInAppItem } from "./inApp";
import type { ListNotificationsQuery } from "./schema";

/**
 * The bell: a user's own in-app notifications. Every function takes the caller's user id from the authenticated session and only
 * ever reads rows with that user id - nothing in a request names whose notifications they are. A row that is not the caller's
 * (or not a bell entry) is a 404, the same as one that does not exist.
 *
 * `audience` is the portal asking (investor or admin): it limits the list to the events that audience is sent, so an
 * entry can never be shown on the wrong side.
 *
 * An entry taken back (`withdrawnAt`, e.g. its project update was retracted) is in no list or count. Opened from a list that still
 * had it, it answers 200 with fixed "no longer available" copy and no link, and nothing is written.
 */

const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function decodeCursor(cursor: string): { at: Date; id: string } | null {
  try {
    const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    const date = new Date(at);
    return id && !Number.isNaN(date.getTime()) ? { at: date, id } : null;
  } catch {
    return null;
  }
}

const ownBellWhere = (userId: string, audience: NotificationAudience) => ({ userId, channel: NotificationChannel.in_app, type: { in: inAppTypesFor(audience) } });
const bellWhere = (userId: string, audience: NotificationAudience) => ({ ...ownBellWhere(userId, audience), withdrawnAt: null });

export async function unreadCount(userId: string, audience: NotificationAudience): Promise<number> {
  return prisma.notification.count({ where: { ...bellWhere(userId, audience), read: false } });
}

export async function listNotifications(userId: string, audience: NotificationAudience, query: ListNotificationsQuery) {
  const cursor = query.before ? decodeCursor(query.before) : null;
  const rows = await prisma.notification.findMany({
    where: {
      ...bellWhere(userId, audience),
      ...(cursor ? { OR: [{ createdAt: { lt: cursor.at } }, { createdAt: cursor.at, id: { lt: cursor.id } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
  });
  const page = rows.slice(0, query.limit);
  const items = page.map(toInAppItem).filter((i): i is InAppItem => i !== null);
  return {
    items,
    nextCursor: rows.length > query.limit ? encodeCursor(page[page.length - 1].createdAt, page[page.length - 1].id) : null,
    unreadCount: await unreadCount(userId, audience),
  };
}

export async function markRead(actor: AuditContext, audience: NotificationAudience, id: string) {
  const item = await prisma.$transaction(async (tx) => {
    const row = await tx.notification.findFirst({ where: { id, ...ownBellWhere(actor.actorId, audience) } });
    if (!row) throw new NotFoundError("Notification");
    if (row.withdrawnAt) return withdrawnInAppItem(row);
    if (!row.read) {
      await tx.notification.update({ where: { id }, data: { read: true, updatedAt: new Date() } });
      await auditLog(tx, { actor: actor.actorId, action: "notification_read", entity: "notification", entityId: id, details: { type: row.type }, ip: actor.ip });
    }
    return toInAppItem({ ...row, read: true });
  });
  if (!item) throw new NotFoundError("Notification");
  return { notification: item, unreadCount: await unreadCount(actor.actorId, audience) };
}

export async function markAllRead(actor: AuditContext, audience: NotificationAudience) {
  const marked = await prisma.$transaction(async (tx) => {
    const done = await tx.notification.updateMany({ where: { ...bellWhere(actor.actorId, audience), read: false }, data: { read: true, updatedAt: new Date() } });
    if (done.count > 0) {
      await auditLog(tx, { actor: actor.actorId, action: "notifications_all_read", entity: "notification", details: { count: done.count }, ip: actor.ip });
    }
    return done.count;
  });
  return { marked, unreadCount: 0 as const };
}
