import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./service";
import type { ListOwnTicketsQuery } from "./schema";

const idOf = (req: Request) => (req.validated!.params as { id: string }).id;

export async function presign(req: Request, res: Response) {
  res.status(200).json(await service.presignOwnAttachment(req.user!.sub, req.body));
}

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listOwnTickets(req.user!.sub, req.validated!.query as ListOwnTicketsQuery));
}

export async function summary(req: Request, res: Response) {
  res.status(200).json(await service.ownTicketSummary(req.user!.sub));
}

export async function create(req: Request, res: Response) {
  res.status(201).json(await service.createTicket(auditContextOf(req), req.body));
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await service.getOwnTicket(req.user!.sub, idOf(req)));
}

export async function reply(req: Request, res: Response) {
  res.status(201).json(await service.replyToOwnTicket(auditContextOf(req), idOf(req), req.body));
}

export async function close(req: Request, res: Response) {
  res.status(200).json(await service.closeOwnTicket(auditContextOf(req), idOf(req)));
}

export async function download(req: Request, res: Response) {
  const { id, attachmentId } = req.validated!.params as { id: string; attachmentId: string };
  res.status(200).json(await service.downloadOwnAttachment(req.user!.sub, id, attachmentId));
}
