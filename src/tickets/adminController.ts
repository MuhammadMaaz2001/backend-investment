import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./adminService";
import type { ListTicketsQuery } from "./adminSchema";

const idOf = (req: Request) => (req.validated!.params as { id: string }).id;
// The caller's roles as liveAdminGuard just re-read them from the database.
const rolesOf = (req: Request) => req.user!.roles as string[];

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listTickets(auditContextOf(req), req.validated!.query as ListTicketsQuery));
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await service.getTicket(auditContextOf(req), rolesOf(req), idOf(req)));
}

export async function presign(req: Request, res: Response) {
  res.status(200).json(await service.presignReplyAttachment(idOf(req), req.body));
}

export async function reply(req: Request, res: Response) {
  res.status(201).json(await service.replyToTicket(auditContextOf(req), rolesOf(req), idOf(req), req.body));
}

export async function note(req: Request, res: Response) {
  res.status(201).json(await service.addNote(auditContextOf(req), rolesOf(req), idOf(req), req.body));
}

export async function assign(req: Request, res: Response) {
  res.status(200).json(await service.assignTicket(auditContextOf(req), rolesOf(req), idOf(req), req.body));
}

export async function status(req: Request, res: Response) {
  res.status(200).json(await service.changeStatus(auditContextOf(req), rolesOf(req), idOf(req), req.body));
}

export async function download(req: Request, res: Response) {
  const { id, attachmentId } = req.validated!.params as { id: string; attachmentId: string };
  res.status(200).json(await service.downloadAttachment(auditContextOf(req), id, attachmentId));
}
