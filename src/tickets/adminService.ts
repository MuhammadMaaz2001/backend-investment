import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { getPresignedGetUrl } from "../lib/s3";
import { auditLog, AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors, type ActorRef } from "../lib/actors";
import { enqueueDispatch, notify } from "../notifications/service";
import { ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { S3_PRESIGN_EXPIRY_SECONDS, SIGN_IN_BLOCKED_STATUSES, TICKET_ADMIN_ROLES } from "../config/constants";
import { attachmentsByMessage, insertMessage, lockTicket, presignAttachment, translateAttachmentConflict, verifyAttachments } from "./common";
import type { AddNoteInput, AdminReplyInput, AssignTicketInput, ChangeStatusInput, ListTicketsQuery } from "./adminSchema";
import type { TicketPresignInput } from "./schema";

/**
 * The administrators' side of support tickets. Admin and super admin write (answer, assign, note, change status: the routes are
 * guarded, and a write here assumes it); every admin role may read. Opening a ticket is audited (it shows an investor's words).
 * An administrator is always named as {id, name, email} (lib/actors.ts). Message text, and the text of a note, is never put in an
 * audit entry, a log line, an email or a notification: those carry ids and statuses only.
 */

const LIST_INCLUDE = {
  investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } },
  investment: { select: { id: true, internalRef: true } },
  package: { select: { id: true, name: true } },
} as const;
type Row = Prisma.SupportTicketGetPayload<{ include: typeof LIST_INCLUDE }>;

function rowView(t: Row, actors: Map<string, ActorRef>) {
  return {
    id: t.id,
    issueType: t.issueType,
    subject: t.subject,
    status: t.status,
    investor: { id: t.investor.id, fullName: t.investor.fullName ?? "", email: t.investor.user.email, rfid: t.investor.investorRfid ?? null },
    assignedTo: actorOf(t.assignedTo, actors),
    investment: t.investment ? { id: t.investment.id, internalRef: t.investment.internalRef } : null,
    package: t.package ? { id: t.package.id, name: t.package.name } : null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    lastMessageAt: t.lastMessageAt.toISOString(),
    lastMessageFrom: t.lastSenderKind,
  };
}

export async function listTickets(actor: AuditContext, query: ListTicketsQuery) {
  const where: Prisma.SupportTicketWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.issueType ? { issueType: query.issueType } : {}),
    ...(query.investorId ? { investorId: query.investorId } : {}),
    ...(query.assignedToMe ? { assignedTo: actor.actorId } : {}),
    ...(query.unassigned ? { assignedTo: null } : {}),
  };
  const order: Prisma.SortOrder = query.sort === "oldest" ? "asc" : "desc";
  const [total, rows] = await Promise.all([
    prisma.supportTicket.count({ where }),
    prisma.supportTicket.findMany({
      where,
      include: LIST_INCLUDE,
      orderBy: [{ lastMessageAt: order }, { id: order }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);
  const actors = await resolveActors(prisma, rows.map((r) => r.assignedTo));
  return { tickets: rows.map((r) => rowView(r, actors)), total, page: query.page, pageSize: query.pageSize };
}

async function detailOf(id: string, canAct: boolean) {
  const ticket = await prisma.supportTicket.findUnique({ where: { id }, include: LIST_INCLUDE });
  if (!ticket) throw new NotFoundError("Ticket");
  const [messages, attachments, notes] = await Promise.all([
    prisma.ticketMessage.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    prisma.ticketAttachment.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    prisma.ticketInternalNote.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
  ]);
  const actors = await resolveActors(prisma, [ticket.assignedTo, ...messages.filter((m) => m.senderKind === "admin").map((m) => m.senderId), ...notes.map((n) => n.authorId)]);
  const files = attachmentsByMessage(attachments);
  return {
    ticket: {
      ...rowView(ticket, actors),
      messages: messages.map((m) => ({
        id: m.id,
        from: m.senderKind,
        sender: m.senderKind === "admin" ? actorOf(m.senderId, actors) : null,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
        attachments: files.get(m.id) ?? [],
      })),
      notes: notes.map((n) => ({ id: n.id, author: actorOf(n.authorId, actors), body: n.body, createdAt: n.createdAt.toISOString() })),
      canAct,
    },
  };
}

/** `roles` are the caller's roles now (liveAdminGuard re-reads them): only admin and super admin can act. */
export const canActOnTickets = (roles: string[]) => roles.some((r) => (TICKET_ADMIN_ROLES as string[]).includes(r));

export async function getTicket(actor: AuditContext, roles: string[], id: string) {
  const detail = await detailOf(id, canActOnTickets(roles));
  await auditLog(prisma, { actor: actor.actorId, action: "ticket_viewed", entity: "support_ticket", entityId: id, ip: actor.ip });
  return detail;
}

/** A presigned upload for a file to go on an administrator's reply: it lives in the ticket's investor's folder, like the investor's own. */
export async function presignReplyAttachment(id: string, input: TicketPresignInput) {
  const ticket = await prisma.supportTicket.findUnique({ where: { id }, select: { investorId: true } });
  if (!ticket) throw new NotFoundError("Ticket");
  return presignAttachment(ticket.investorId, input);
}

export async function replyToTicket(actor: AuditContext, roles: string[], id: string, input: AdminReplyInput) {
  const existing = await prisma.supportTicket.findUnique({ where: { id }, select: { investorId: true, status: true } });
  if (!existing) throw new NotFoundError("Ticket");
  if (existing.status === "closed") throw new ConflictError("This ticket is closed. Reopen it first if you need to answer.");

  const attachments = await verifyAttachments(existing.investorId, input.attachments);
  const now = new Date();
  let outcome;
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const ticket = await lockTicket(tx, id);
      if (!ticket) throw new NotFoundError("Ticket");
      if (ticket.status === "closed") throw new ConflictError("This ticket is closed. Reopen it first if you need to answer.");

      const message = await insertMessage(tx, { ticketId: id, senderId: actor.actorId, senderKind: "admin", body: input.message, attachments, now });
      await tx.supportTicket.update({ where: { id }, data: { status: "awaiting_investor", lastMessageAt: now, lastSenderKind: "admin", updatedAt: now } });
      await auditLog(tx, {
        actor: actor.actorId,
        action: "ticket_reply_posted",
        entity: "support_ticket",
        entityId: id,
        details: { by: "admin", messageId: message.id, attachmentCount: attachments.length, statusFrom: ticket.status, statusTo: "awaiting_investor" },
        ip: actor.ip,
      });
      // The investor is told in the app of every reply (investors get no email for an update).
      const { notificationIds } = await notify(tx, { type: "investor.ticket_replied", userId: ticket.investor.userId, payload: { ticketId: id } });
      return { notificationIds };
    });
  } catch (err) {
    translateAttachmentConflict(err);
  }
  await enqueueDispatch(outcome.notificationIds);
  return detailOf(id, canActOnTickets(roles));
}

export async function addNote(actor: AuditContext, roles: string[], id: string, input: AddNoteInput) {
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const ticket = await lockTicket(tx, id);
    if (!ticket) throw new NotFoundError("Ticket");
    const note = await tx.ticketInternalNote.create({ data: { ticketId: id, authorId: actor.actorId, body: input.body, createdAt: now } });
    await auditLog(tx, { actor: actor.actorId, action: "ticket_note_added", entity: "support_ticket", entityId: id, details: { noteId: note.id }, ip: actor.ip });
  });
  return detailOf(id, canActOnTickets(roles));
}

export async function assignTicket(actor: AuditContext, roles: string[], id: string, input: AssignTicketInput) {
  const notificationIds = await prisma.$transaction(async (tx) => {
    const ticket = await lockTicket(tx, id);
    if (!ticket) throw new NotFoundError("Ticket");

    if (input.assigneeId) {
      const assignee = await tx.user.findUnique({
        where: { id: input.assigneeId },
        select: { status: true, userRoles: { select: { roleKey: true } } },
      });
      const eligible = assignee && !SIGN_IN_BLOCKED_STATUSES.includes(assignee.status) && assignee.userRoles.some((r) => (TICKET_ADMIN_ROLES as string[]).includes(r.roleKey));
      if (!eligible) throw new ValidationError({ formErrors: [], fieldErrors: { assigneeId: ["Choose an active admin or super admin"] } });
    }
    // Assigning to who already has it changes nothing: no audit entry, no notice.
    if (ticket.assignedTo === input.assigneeId) return [];

    const now = new Date();
    await tx.supportTicket.update({ where: { id }, data: { assignedTo: input.assigneeId, updatedAt: now } });
    await auditLog(tx, { actor: actor.actorId, action: "ticket_assigned", entity: "support_ticket", entityId: id, details: { from: ticket.assignedTo, to: input.assigneeId }, ip: actor.ip });
    // The new assignee hears of it in the app and by email (no message text); someone who assigns a ticket to themselves is not told.
    if (!input.assigneeId || input.assigneeId === actor.actorId) return [];
    return (await notify(tx, { type: "tickets.assigned", userId: input.assigneeId, payload: { ticketId: id } })).notificationIds;
  });
  await enqueueDispatch(notificationIds);
  return detailOf(id, canActOnTickets(roles));
}

export async function changeStatus(actor: AuditContext, roles: string[], id: string, input: ChangeStatusInput) {
  const notificationIds = await prisma.$transaction(async (tx) => {
    const ticket = await lockTicket(tx, id);
    if (!ticket) throw new NotFoundError("Ticket");
    if (ticket.status === input.status) return [];
    await tx.supportTicket.update({ where: { id }, data: { status: input.status, updatedAt: new Date() } });
    await auditLog(tx, { actor: actor.actorId, action: "ticket_status_changed", entity: "support_ticket", entityId: id, details: { from: ticket.status, to: input.status }, ip: actor.ip });
    // The investor hears (in the app) when the ticket is first set to resolved or closed; going from resolved to closed, or reopening it, tells them nothing more.
    const finished = (status: string) => status === "resolved" || status === "closed";
    if (!finished(input.status) || finished(ticket.status)) return [];
    return (await notify(tx, { type: "investor.ticket_resolved", userId: ticket.investor.userId, payload: { ticketId: id } })).notificationIds;
  });
  await enqueueDispatch(notificationIds);
  return detailOf(id, canActOnTickets(roles));
}

/** A short-lived link to a file on any ticket. Every open is audited (it is an investor's document). */
export async function downloadAttachment(actor: AuditContext, ticketId: string, attachmentId: string) {
  const attachment = await prisma.ticketAttachment.findFirst({ where: { id: attachmentId, ticketId } });
  if (!attachment) throw new NotFoundError("Attachment");
  await auditLog(prisma, { actor: actor.actorId, action: "ticket_attachment_downloaded", entity: "support_ticket", entityId: ticketId, details: { attachmentId }, ip: actor.ip });
  return { url: await getPresignedGetUrl(attachment.objectKey, S3_PRESIGN_EXPIRY_SECONDS, { filename: attachment.fileName, contentType: attachment.contentType }) };
}
