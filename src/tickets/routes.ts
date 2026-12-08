import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { INVESTOR_ROLES } from "../config/constants";
import * as controller from "./controller";
import { createTicketSchema, listOwnTicketsQuerySchema, replyTicketSchema, ticketAttachmentParamsSchema, ticketIdParamsSchema, ticketPresignSchema } from "./schema";

// The investor's own support tickets, mounted at /tickets. Ownership is the session's alone: nothing in a body or URL names an investor,
// and a ticket or file that is not theirs is a 404.
export const ticketsRouter = Router();

ticketsRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

ticketsRouter.get("/", validateQuery(listOwnTicketsQuerySchema), controller.list);
ticketsRouter.post("/", validateBody(createTicketSchema), controller.create);
ticketsRouter.post("/attachments/presign", validateBody(ticketPresignSchema), controller.presign);
ticketsRouter.get("/summary", controller.summary); // before /:id, which would take "summary" for an id
ticketsRouter.get("/:id", validateParams(ticketIdParamsSchema), controller.get);
ticketsRouter.post("/:id/replies", validateParams(ticketIdParamsSchema), validateBody(replyTicketSchema), controller.reply);
ticketsRouter.post("/:id/close", validateParams(ticketIdParamsSchema), controller.close);
ticketsRouter.get("/:id/attachments/:attachmentId/download", validateParams(ticketAttachmentParamsSchema), controller.download);
