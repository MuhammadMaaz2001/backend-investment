import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { getRedis } from "../lib/redis";
import { getPresignedGetUrl } from "../lib/s3";
import { auditLog, AuditContext } from "../lib/auditLog";
import { resolveOwnInvestorProfile } from "../investors/service";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { ConflictError, NotFoundError, TooManyRequestsError } from "../errors/AppError";
import { S3_PRESIGN_EXPIRY_SECONDS, TICKET_MAX_INVESTOR_REPLIES_PER_HOUR, TICKET_MAX_NEW_PER_DAY } from "../config/constants";
import {
  allTicketAdmins,
  attachmentsByMessage,
  insertMessage,
  lockTicket,
  presignAttachment,
  replyRecipients,
  translateAttachmentConflict,
  verifyAttachments,
} from "./common";
import type { CreateTicketInput, ListOwnTicketsQuery, ReplyTicketInput, TicketPresignInput } from "./schema";

/**
 * The investor's side of support tickets. Ownership is the session's alone: the investor is resolved from the signed-in user, never
 * from the request, and a ticket or file that is not theirs is a 404 exactly like one that does not exist. The investor never sees an
 * administrator, an assignment or an internal note: every shape below is built field by field. Message text is stored and returned;
 * it is never logged and never put in an audit entry, an email or a notification.
 */

const WITH_LINKS = { investment: { select: { id: true, internalRef: true } }, package: { select: { id: true, name: true } } } as const;
type TicketRow = Prisma.SupportTicketGetPayload<{ include: typeof WITH_LINKS }>;

function ownTicketView(t: TicketRow) {
  return {
    id: t.id,
    issueType: t.issueType,
    subject: t.subject,
    status: t.status,
    investment: t.investment ? { id: t.investment.id, internalRef: t.investment.internalRef } : null,
    package: t.package ? { id: t.package.id, name: t.package.name } : null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    lastMessageAt: t.lastMessageAt.toISOString(),
    lastMessageFrom: t.lastSenderKind === "investor" ? ("you" as const) : ("support" as const),
  };
}

async function loadOwnTicket(investorId: string, id: string): Promise<TicketRow> {
  const ticket = await prisma.supportTicket.findFirst({ where: { id, investorId }, include: WITH_LINKS });
  if (!ticket) throw new NotFoundError("Ticket");
  return ticket;
}

async function ownDetail(investorId: string, id: string) {
  const ticket = await loadOwnTicket(investorId, id);
  const [messages, attachments] = await Promise.all([
    prisma.ticketMessage.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    prisma.ticketAttachment.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
  ]);
  const files = attachmentsByMessage(attachments);
  return {
    ticket: {
      ...ownTicketView(ticket),
      messages: messages.map((m) => ({
        id: m.id,
        from: m.senderKind === "investor" ? ("you" as const) : ("support" as const),
        body: m.body,
        createdAt: m.createdAt.toISOString(),
        attachments: files.get(m.id) ?? [],
      })),
    },
  };
}

export async function presignOwnAttachment(userId: string, input: TicketPresignInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  return presignAttachment(investor.id, input);
}

export async function listOwnTickets(userId: string, query: ListOwnTicketsQuery) {
  const investor = await resolveOwnInvestorProfile(userId);
  const where: Prisma.SupportTicketWhereInput = { investorId: investor.id, ...(query.status ? { status: query.status } : {}) };
  const [total, rows] = await Promise.all([
    prisma.supportTicket.count({ where }),
    prisma.supportTicket.findMany({
      where,
      include: WITH_LINKS,
      orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);
  return { tickets: rows.map(ownTicketView), total, page: query.page, pageSize: query.pageSize };
}

/** How many of the investor's own tickets are in each state, for the dashboard. Closed tickets are not counted. */
export async function ownTicketSummary(userId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const rows = await prisma.supportTicket.groupBy({ by: ["status"], where: { investorId: investor.id, status: { not: "closed" } }, _count: { _all: true } });
  const count = (status: "open" | "awaiting_investor" | "awaiting_admin" | "resolved") => rows.find((r) => r.status === status)?._count._all ?? 0;
  return { open: count("open"), awaitingInvestor: count("awaiting_investor"), awaitingAdmin: count("awaiting_admin"), resolved: count("resolved") };
}

export async function getOwnTicket(userId: string, id: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  return ownDetail(investor.id, id);
}

/** What the investor may link a ticket to: one of their own investments, or a package they can see (published, or one they invested in). */
async function resolveLink(investorId: string, input: CreateTicketInput) {
  if (input.investmentId) {
    const investment = await prisma.investment.findFirst({ where: { id: input.investmentId, investorId }, select: { id: true } });
    if (!investment) throw new NotFoundError("Investment");
  }
  if (input.packageId) {
    const pkg = await prisma.package.findFirst({
      where: { id: input.packageId, OR: [{ status: "published" }, { investments: { some: { investorId } } }] },
      select: { id: true },
    });
    if (!pkg) throw new NotFoundError("Package");
  }
}

export async function createTicket(actor: AuditContext, input: CreateTicketInput) {
  const investor = await resolveOwnInvestorProfile(actor.actorId);
  await resolveLink(investor.id, input);

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const tooMany = () => new TooManyRequestsError("You have opened several tickets today. Please try again tomorrow, or reply to one of your open tickets.", 60 * 60);
  if ((await prisma.supportTicket.count({ where: { investorId: investor.id, createdAt: { gte: since } } })) >= TICKET_MAX_NEW_PER_DAY) throw tooMany();

  const attachments = await verifyAttachments(investor.id, input.attachments);

  const now = new Date();
  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      // The investor's row is the lock: two tickets opened at once are counted one after the other, so the daily limit holds.
      await tx.$queryRaw`SELECT id FROM investor_profiles WHERE id = ${investor.id}::uuid FOR UPDATE`;
      if ((await tx.supportTicket.count({ where: { investorId: investor.id, createdAt: { gte: since } } })) >= TICKET_MAX_NEW_PER_DAY) throw tooMany();

      const ticket = await tx.supportTicket.create({
        data: {
          investorId: investor.id,
          investmentId: input.investmentId ?? null,
          packageId: input.packageId ?? null,
          issueType: input.issueType,
          subject: input.subject,
          status: "open",
          lastMessageAt: now,
          lastSenderKind: "investor",
          createdAt: now,
          updatedAt: now,
        },
      });
      const message = await insertMessage(tx, { ticketId: ticket.id, senderId: actor.actorId, senderKind: "investor", body: input.message, attachments, now });
      await auditLog(tx, {
        actor: actor.actorId,
        action: "ticket_created",
        entity: "support_ticket",
        entityId: ticket.id,
        details: { issueType: input.issueType, investmentId: input.investmentId ?? null, packageId: input.packageId ?? null, messageId: message.id, attachmentCount: attachments.length },
        ip: actor.ip,
      });
      const { notificationIds } = await notifyMany(tx, { type: "tickets.created", userIds: await allTicketAdmins(tx), payload: { ticketId: ticket.id } });
      return { ticket, notificationIds };
    });
  } catch (err) {
    translateAttachmentConflict(err);
  }
  await enqueueDispatch(created.notificationIds);
  return ownDetail(investor.id, created.ticket.id);
}

/** At most TICKET_MAX_INVESTOR_REPLIES_PER_HOUR replies an hour per investor, counted in Redis (atomic), the same way bank-detail requests are. */
async function takeReplySlot(investorId: string): Promise<void> {
  const key = `ticket_replies:${investorId}`;
  const count = await getRedis().incr(key);
  if (count === 1) await getRedis().expire(key, 3600);
  if (count > TICKET_MAX_INVESTOR_REPLIES_PER_HOUR) {
    throw new TooManyRequestsError("You have sent a lot of replies in the last hour. Please wait a while before sending another.", await getRedis().ttl(key));
  }
}

const CLOSED_MESSAGE = "This ticket is closed. Please open a new ticket if you still need help.";

export async function replyToOwnTicket(actor: AuditContext, id: string, input: ReplyTicketInput) {
  const investor = await resolveOwnInvestorProfile(actor.actorId);
  const existing = await loadOwnTicket(investor.id, id);
  if (existing.status === "closed") throw new ConflictError(CLOSED_MESSAGE);

  const attachments = await verifyAttachments(investor.id, input.attachments);
  await takeReplySlot(investor.id);

  const now = new Date();
  let outcome;
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const ticket = await lockTicket(tx, id);
      if (!ticket || ticket.investorId !== investor.id) throw new NotFoundError("Ticket");
      if (ticket.status === "closed") throw new ConflictError(CLOSED_MESSAGE);

      const message = await insertMessage(tx, { ticketId: id, senderId: actor.actorId, senderKind: "investor", body: input.message, attachments, now });
      // An investor's reply always puts the ticket in front of the administrators again, a resolved one included.
      await tx.supportTicket.update({ where: { id }, data: { status: "awaiting_admin", lastMessageAt: now, lastSenderKind: "investor", updatedAt: now } });
      await auditLog(tx, {
        actor: actor.actorId,
        action: "ticket_reply_posted",
        entity: "support_ticket",
        entityId: id,
        details: { by: "investor", messageId: message.id, attachmentCount: attachments.length, statusFrom: ticket.status, statusTo: "awaiting_admin" },
        ip: actor.ip,
      });
      const { notificationIds } = await notifyMany(tx, { type: "tickets.investor_replied", userIds: await replyRecipients(tx, ticket.assignedTo), payload: { ticketId: id } });
      return { notificationIds };
    });
  } catch (err) {
    translateAttachmentConflict(err);
  }
  await enqueueDispatch(outcome.notificationIds);
  return ownDetail(investor.id, id);
}

export async function closeOwnTicket(actor: AuditContext, id: string) {
  const investor = await resolveOwnInvestorProfile(actor.actorId);
  await loadOwnTicket(investor.id, id);
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const ticket = await lockTicket(tx, id);
    if (!ticket || ticket.investorId !== investor.id) throw new NotFoundError("Ticket");
    if (ticket.status === "closed") throw new ConflictError("This ticket is already closed.");
    await tx.supportTicket.update({ where: { id }, data: { status: "closed", updatedAt: now } });
    await auditLog(tx, { actor: actor.actorId, action: "ticket_closed_by_investor", entity: "support_ticket", entityId: id, details: { statusFrom: ticket.status }, ip: actor.ip });
  });
  return ownDetail(investor.id, id);
}

/** A short-lived link to one file on the investor's own ticket. Not theirs, or not on that ticket: 404. */
export async function downloadOwnAttachment(userId: string, ticketId: string, attachmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const attachment = await prisma.ticketAttachment.findFirst({ where: { id: attachmentId, ticketId, ticket: { investorId: investor.id } } });
  if (!attachment) throw new NotFoundError("Attachment");
  return { url: await getPresignedGetUrl(attachment.objectKey, S3_PRESIGN_EXPIRY_SECONDS, { filename: attachment.fileName, contentType: attachment.contentType }) };
}
