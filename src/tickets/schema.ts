import { z } from "zod";
import { KYC_ALLOWED_MIME_TYPES, TICKET_ATTACHMENT_MAX_BYTES, TICKET_MAX_ATTACHMENTS, TICKET_MESSAGE_MAX, TICKET_SUBJECT_MAX } from "../config/constants";
import { optionalString } from "../lib/zod";

// Support tickets (Slice 7.2). The investor opens a ticket, replies and closes it; admin and super admin answer. This file holds what both
// sides share (statuses, attachments) and the investor's request and response shapes; the admin's are in adminSchema.ts.

export const TICKET_ISSUE_TYPES = ["kyc", "payment", "documents", "payout", "withdrawal", "package_query", "technical", "general"] as const;
export const TICKET_STATUSES = ["open", "awaiting_investor", "awaiting_admin", "resolved", "closed"] as const;

export const ticketIdParamsSchema = z.object({ id: z.string().uuid() });
export const ticketAttachmentParamsSchema = z.object({ id: z.string().uuid(), attachmentId: z.string().uuid() });

// ---------- Shared request pieces ----------

export const ticketMessageText = z
  .string()
  .trim()
  .min(1, "Write a message")
  .max(TICKET_MESSAGE_MAX)
  .meta({ description: "Plain text, up to 5,000 characters. Escape it when showing it." });

export const attachmentInputSchema = z.strictObject({
  objectKey: z.string().min(1).max(1024).meta({ description: "The `objectKey` from the presign call, after the file was uploaded to its `uploadUrl`." }),
  fileName: z.string().trim().min(1).max(255).meta({ description: "The name to show for the file." }),
});
export type AttachmentInput = z.infer<typeof attachmentInputSchema>;

export const attachmentsInputSchema = z
  .array(attachmentInputSchema)
  .max(TICKET_MAX_ATTACHMENTS, `At most ${TICKET_MAX_ATTACHMENTS} files per message`)
  .default([])
  .meta({ description: "Up to 5 files (PDF, JPEG or PNG, 10 MB each), each uploaded through a presign first. Read back and checked when the message is sent; a refused file is deleted." });

export const ticketPresignSchema = z.strictObject({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.enum(KYC_ALLOWED_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(TICKET_ATTACHMENT_MAX_BYTES, "That file is too large (10 MB at most)"),
});
export type TicketPresignInput = z.infer<typeof ticketPresignSchema>;

// ---------- Investor requests ----------

export const createTicketSchema = z
  .strictObject({
    issueType: z.enum(TICKET_ISSUE_TYPES),
    subject: z.string().trim().min(1, "Give the ticket a subject").max(TICKET_SUBJECT_MAX),
    message: ticketMessageText,
    investmentId: optionalString(z.string().uuid()).meta({ description: "One of the investor's own investments this is about. Not their own: 404." }),
    packageId: optionalString(z.string().uuid()).meta({ description: "A package this is about. Not together with `investmentId`." }),
    attachments: attachmentsInputSchema,
  })
  .refine((v) => !(v.investmentId && v.packageId), { message: "Link either an investment or a package, not both", path: ["packageId"] });
export type CreateTicketInput = z.infer<typeof createTicketSchema>;

export const replyTicketSchema = z.strictObject({ message: ticketMessageText, attachments: attachmentsInputSchema });
export type ReplyTicketInput = z.infer<typeof replyTicketSchema>;

export const listOwnTicketsQuerySchema = z.object({
  status: optionalString(z.enum(TICKET_STATUSES)),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
export type ListOwnTicketsQuery = z.infer<typeof listOwnTicketsQuerySchema>;

// ---------- Response shapes ----------

const statusEnum = z.enum(TICKET_STATUSES);
const issueTypeEnum = z.enum(TICKET_ISSUE_TYPES);

export const ticketAttachmentEntity = z
  .object({
    id: z.string().uuid(),
    fileName: z.string(),
    contentType: z.enum(KYC_ALLOWED_MIME_TYPES),
    sizeBytes: z.number().int(),
  })
  .meta({ id: "TicketAttachment" });

export const ticketPresignResponseSchema = z.object({
  uploadUrl: z.string().meta({ description: "Pre-signed PUT url: upload the file directly to this with the same Content-Type, not to the API." }),
  objectKey: z.string(),
  expiresIn: z.number().int(),
});

export const ticketDownloadResponseSchema = z.object({ url: z.string().meta({ description: "A link good for about five minutes." }) });

const linkedInvestment = z.object({ id: z.string().uuid(), internalRef: z.string() });
const linkedPackage = z.object({ id: z.string().uuid(), name: z.string() });

export const ownTicketEntity = z
  .object({
    id: z.string().uuid(),
    issueType: issueTypeEnum,
    subject: z.string(),
    status: statusEnum.meta({
      description:
        "open = nobody has answered yet; awaiting_admin = you wrote last; awaiting_investor = we replied and are waiting for you; resolved = we consider it answered (replying reopens it); closed = finished (no more replies).",
    }),
    investment: linkedInvestment.nullable(),
    package: linkedPackage.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastMessageAt: z.string(),
    lastMessageFrom: z.enum(["you", "support"]),
  })
  .meta({ id: "OwnTicket" });

export const ownTicketMessageEntity = z
  .object({
    id: z.string().uuid(),
    from: z.enum(["you", "support"]).meta({ description: "Support staff are never named." }),
    body: z.string().meta({ description: "Plain text: escape it when showing it." }),
    createdAt: z.string(),
    attachments: z.array(ticketAttachmentEntity),
  })
  .meta({ id: "OwnTicketMessage" });

export const ownTicketDetailEntity = ownTicketEntity.extend({ messages: z.array(ownTicketMessageEntity) }).meta({ id: "OwnTicketDetail" });

export const listOwnTicketsResponseSchema = z.object({ tickets: z.array(ownTicketEntity), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });
export const ownTicketDetailResponseSchema = z.object({ ticket: ownTicketDetailEntity });
export const ownTicketSummaryResponseSchema = z
  .object({
    open: z.number().int().meta({ description: "Opened and not yet answered by support." }),
    awaitingInvestor: z.number().int().meta({ description: "Support answered and is waiting for the investor." }),
    awaitingAdmin: z.number().int().meta({ description: "The investor replied and is waiting for support." }),
    resolved: z.number().int(),
  })
  .meta({ description: "The caller's own tickets by state. Closed tickets are not counted." });
