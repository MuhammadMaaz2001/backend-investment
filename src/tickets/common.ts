import { randomUUID } from "crypto";
import { Prisma } from "../generated/prisma/client";
import type { TicketSenderKind } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { getPresignedPutUrl } from "../lib/s3";
import { assertKeyUnder, safeKeyFileName, verifyUploadedObject } from "../uploads/verify";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { BadRequestError } from "../errors/AppError";
import { KYC_ALLOWED_MIME_TYPES, S3_PRESIGN_EXPIRY_SECONDS, TICKET_ADMIN_ROLES, TICKET_ATTACHMENT_MAX_BYTES } from "../config/constants";
import type { AttachmentInput, TicketPresignInput } from "./schema";

/**
 * What the investor's and the administrators' ticket code share: attachments (one folder per investor, so a key can be checked as
 * belonging to the right person), the thread's one writer, and who is told of what. Nothing here logs or audits message text.
 */

export interface VerifiedAttachment {
  objectKey: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

/** The folder a ticket's files live in: the investor's own, whoever uploads (the investor, or an admin answering them). */
export const attachmentFolderFor = (investorId: string) => `tickets/${investorId}/`;

/** A name to show for a file: no path, no control characters. The object key is built separately and never from this. */
function displayName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\/]/g, "_").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 255) : "file";
}

/** A presigned upload for one file of the ticket's investor. Nothing is stored in the database until the message is sent. */
export async function presignAttachment(investorId: string, input: TicketPresignInput) {
  const safeName = safeKeyFileName(input.fileName);
  const objectKey = `${attachmentFolderFor(investorId)}${randomUUID()}-${safeName}`;
  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);
  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

/**
 * Checks every file a message names before anything is written: each key sits in the investor's folder and has not been used by an
 * earlier message (checked BEFORE reading the object, because a refused file is deleted and must never be one that is already
 * attached), then the stored object is read back (exists, within the limit, an allowed type that its first bytes agree with, the
 * scan hook). The type and size stored are what was found, never what the client claimed.
 */
export async function verifyAttachments(investorId: string, attachments: AttachmentInput[]): Promise<VerifiedAttachment[]> {
  if (attachments.length === 0) return [];
  const keys = attachments.map((a) => a.objectKey);
  if (new Set(keys).size !== keys.length) throw new BadRequestError("The same file was attached twice.");
  for (const key of keys) assertKeyUnder(key, attachmentFolderFor(investorId));
  if (await prisma.ticketAttachment.findFirst({ where: { objectKey: { in: keys } }, select: { id: true } })) {
    throw new BadRequestError("One of those files was already sent on a message. Please upload it again.");
  }
  const verified: VerifiedAttachment[] = [];
  for (const a of attachments) {
    const found = await verifyUploadedObject(a.objectKey, { allowedMimeTypes: KYC_ALLOWED_MIME_TYPES, maxBytes: TICKET_ATTACHMENT_MAX_BYTES });
    verified.push({ objectKey: a.objectKey, fileName: displayName(a.fileName), contentType: found.contentType, sizeBytes: found.sizeBytes });
  }
  return verified;
}

/** Two requests naming the same file at the same moment: the unique key lets one win and the other is told so in plain words. */
export function translateAttachmentConflict(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    throw new BadRequestError("One of those files was already sent on a message. Please upload it again.");
  }
  throw err;
}

/** The thread's one writer: a message and its files, inside the caller's transaction. Does not touch the ticket's status. */
export async function insertMessage(
  tx: Prisma.TransactionClient,
  input: { ticketId: string; senderId: string; senderKind: TicketSenderKind; body: string; attachments: VerifiedAttachment[]; now: Date },
) {
  const message = await tx.ticketMessage.create({
    data: { ticketId: input.ticketId, senderId: input.senderId, senderKind: input.senderKind, body: input.body, createdAt: input.now },
  });
  // Files keep the order they were sent in: each is a millisecond after the one before (the table has no position column, and a
  // shared timestamp would leave their order to the random id).
  for (const [i, a] of input.attachments.entries()) {
    await tx.ticketAttachment.create({
      data: { ticketId: input.ticketId, messageId: message.id, objectKey: a.objectKey, fileName: a.fileName, contentType: a.contentType, sizeBytes: a.sizeBytes, createdAt: new Date(input.now.getTime() + i) },
    });
  }
  return message;
}

/** Locks the ticket row for the rest of the caller's transaction and returns it fresh, so two writers cannot both pass a status check. */
export async function lockTicket(tx: Prisma.TransactionClient, ticketId: string) {
  await tx.$queryRaw`SELECT id FROM support_tickets WHERE id = ${ticketId}::uuid FOR UPDATE`;
  return tx.supportTicket.findUnique({ where: { id: ticketId }, include: { investor: { select: { userId: true } } } });
}

/** Everyone who can act on tickets (admin, super admin) who is still allowed in. */
export const allTicketAdmins = (tx: Prisma.TransactionClient) => getUserIdsWithRoles(TICKET_ADMIN_ROLES, tx);

/** Who hears of an investor's new reply: the assignee alone, while they can still act on tickets; otherwise every admin and super admin. */
export async function replyRecipients(tx: Prisma.TransactionClient, assignedTo: string | null): Promise<string[]> {
  const everyone = await allTicketAdmins(tx);
  return assignedTo && everyone.includes(assignedTo) ? [assignedTo] : everyone;
}

// ---------- Views shared by both sides ----------

export type AttachmentRow = Prisma.TicketAttachmentGetPayload<object>;

export function attachmentView(a: AttachmentRow) {
  return { id: a.id, fileName: a.fileName, contentType: a.contentType, sizeBytes: a.sizeBytes };
}

/** Groups a thread's attachments under their messages in one pass. */
export function attachmentsByMessage(rows: AttachmentRow[]): Map<string, ReturnType<typeof attachmentView>[]> {
  const map = new Map<string, ReturnType<typeof attachmentView>[]>();
  for (const a of rows) {
    const list = map.get(a.messageId) ?? [];
    list.push(attachmentView(a));
    map.set(a.messageId, list);
  }
  return map;
}
