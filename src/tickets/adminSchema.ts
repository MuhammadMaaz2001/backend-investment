import { z } from "zod";
import { actorEntity } from "../lib/actors";
import { optionalString } from "../lib/zod";
import {
  attachmentsInputSchema,
  ticketAttachmentEntity,
  ticketMessageText,
  TICKET_ISSUE_TYPES,
  TICKET_STATUSES,
} from "./schema";

// The administrators' side of support tickets. Admin and super admin answer, assign, add notes and change status; every other admin role reads.

export const listTicketsQuerySchema = z
  .object({
    status: optionalString(z.enum(TICKET_STATUSES)),
    issueType: optionalString(z.enum(TICKET_ISSUE_TYPES)),
    assignedToMe: optionalString(z.literal("true")).meta({ description: "Only tickets assigned to the caller." }),
    unassigned: optionalString(z.literal("true")).meta({ description: "Only tickets nobody is assigned to." }),
    investorId: optionalString(z.string().uuid()),
    sort: z.enum(["newest", "oldest"]).default("newest").meta({ description: "By the time of the last message." }),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine((q) => !(q.assignedToMe && q.unassigned), { message: "Ask for assigned to me or unassigned, not both", path: ["unassigned"] });
export type ListTicketsQuery = z.infer<typeof listTicketsQuerySchema>;

export const adminReplySchema = z.strictObject({ message: ticketMessageText, attachments: attachmentsInputSchema });
export type AdminReplyInput = z.infer<typeof adminReplySchema>;

export const addNoteSchema = z.strictObject({
  body: z.string().trim().min(1, "Write a note").max(5000).meta({ description: "Plain text. Never shown to the investor." }),
});
export type AddNoteInput = z.infer<typeof addNoteSchema>;

export const assignTicketSchema = z.strictObject({
  assigneeId: z.string().uuid().nullable().meta({ description: "An active admin or super admin, or null to take the assignment away." }),
});
export type AssignTicketInput = z.infer<typeof assignTicketSchema>;

export const changeStatusSchema = z.strictObject({ status: z.enum(TICKET_STATUSES) });
export type ChangeStatusInput = z.infer<typeof changeStatusSchema>;

// ---------- Response shapes ----------

const statusEnum = z.enum(TICKET_STATUSES);

export const adminTicketRowEntity = z
  .object({
    id: z.string().uuid(),
    issueType: z.enum(TICKET_ISSUE_TYPES),
    subject: z.string(),
    status: statusEnum,
    investor: z.object({ id: z.string().uuid(), fullName: z.string(), email: z.string(), rfid: z.string().nullable() }),
    assignedTo: actorEntity.nullable(),
    investment: z.object({ id: z.string().uuid(), internalRef: z.string() }).nullable(),
    package: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastMessageAt: z.string(),
    lastMessageFrom: z.enum(["investor", "admin"]),
  })
  .meta({ id: "AdminTicketRow" });

export const adminTicketMessageEntity = z
  .object({
    id: z.string().uuid(),
    from: z.enum(["investor", "admin"]),
    sender: actorEntity.nullable().meta({ description: "The admin who wrote it; null for the investor's own messages." }),
    body: z.string().meta({ description: "Plain text: escape it when showing it." }),
    createdAt: z.string(),
    attachments: z.array(ticketAttachmentEntity),
  })
  .meta({ id: "AdminTicketMessage" });

export const adminTicketNoteEntity = z
  .object({ id: z.string().uuid(), author: actorEntity.nullable(), body: z.string(), createdAt: z.string() })
  .meta({ id: "AdminTicketNote" });

export const adminTicketDetailEntity = adminTicketRowEntity
  .extend({
    messages: z.array(adminTicketMessageEntity),
    notes: z.array(adminTicketNoteEntity).meta({ description: "Internal notes, oldest first. Admin responses only: no investor response carries them." }),
    canAct: z.boolean().meta({ description: "False for an admin role that can only read (finance, compliance): every write is refused 403 for them." }),
  })
  .meta({ id: "AdminTicketDetail" });

export const listTicketsResponseSchema = z.object({ tickets: z.array(adminTicketRowEntity), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });
export const adminTicketDetailResponseSchema = z.object({ ticket: adminTicketDetailEntity });
