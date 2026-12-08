import { Request, Response } from "express";
import { auditContextOf } from "../../lib/auditLog";
import { openCorrectionDocument, presignCorrectionDocument } from "./document";
import { getCorrection, listCorrectionAccounts, listCorrections, previewCorrection, raiseCorrection } from "./service";
import type { ListCorrectionsQueryInput } from "./schema";

const idParam = (req: Request) => (req.validated!.params as { id: string }).id;

export async function presignDocument(req: Request, res: Response) {
  res.status(200).json(await presignCorrectionDocument(req.user!.sub, req.body));
}

export async function preview(req: Request, res: Response) {
  res.status(200).json(await previewCorrection(req.body));
}

export async function raise(req: Request, res: Response) {
  const ctx = auditContextOf(req);
  res.status(201).json(await raiseCorrection({ id: ctx.actorId, roles: req.user!.roles }, req.body, { ip: ctx.ip, userAgent: req.get("user-agent") ?? null }));
}

export async function list(req: Request, res: Response) {
  res.status(200).json(await listCorrections(req.validated!.query as ListCorrectionsQueryInput, req.user!.sub));
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await getCorrection(idParam(req), req.user!.sub));
}

export async function accounts(_req: Request, res: Response) {
  res.status(200).json(await listCorrectionAccounts());
}

export async function document(req: Request, res: Response) {
  const ctx = auditContextOf(req);
  res.status(200).json(await openCorrectionDocument({ id: ctx.actorId, ip: ctx.ip }, idParam(req)));
}
