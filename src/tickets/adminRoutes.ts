import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { ADMIN_ROLES, TICKET_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import { addNoteSchema, adminReplySchema, assignTicketSchema, changeStatusSchema, listTicketsQuerySchema } from "./adminSchema";
import { ticketAttachmentParamsSchema, ticketIdParamsSchema, ticketPresignSchema } from "./schema";

// Mounted at /admin/tickets. Every admin role may read the queue and a ticket; only admin and super admin answer, assign, note or change status.
export const ticketsAdminRouter = Router();

ticketsAdminRouter.use(authGuard, liveAdminGuard, roleGuard([...ADMIN_ROLES]));
const canAct = roleGuard(TICKET_ADMIN_ROLES);

ticketsAdminRouter.get("/", validateQuery(listTicketsQuerySchema), controller.list);
ticketsAdminRouter.get("/:id", validateParams(ticketIdParamsSchema), controller.get);
ticketsAdminRouter.get("/:id/attachments/:attachmentId/download", validateParams(ticketAttachmentParamsSchema), controller.download);
ticketsAdminRouter.post("/:id/attachments/presign", canAct, validateParams(ticketIdParamsSchema), validateBody(ticketPresignSchema), controller.presign);
ticketsAdminRouter.post("/:id/replies", canAct, validateParams(ticketIdParamsSchema), validateBody(adminReplySchema), controller.reply);
ticketsAdminRouter.post("/:id/notes", canAct, validateParams(ticketIdParamsSchema), validateBody(addNoteSchema), controller.note);
ticketsAdminRouter.post("/:id/assign", canAct, validateParams(ticketIdParamsSchema), validateBody(assignTicketSchema), controller.assign);
ticketsAdminRouter.post("/:id/status", canAct, validateParams(ticketIdParamsSchema), validateBody(changeStatusSchema), controller.status);
