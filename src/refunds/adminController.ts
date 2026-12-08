import { Request, Response } from "express";
import * as service from "./service";
import type { CancelRefundInput, ListRefundsQueryInput, PreviewRefundQueryInput } from "./schema";

function idParam(req: Request): string {
  return (req.validated!.params as { id: string }).id;
}

function meta(req: Request) {
  return { ip: req.ip, userAgent: req.get("user-agent") ?? null };
}

export async function preview(req: Request, res: Response) {
  res.status(200).json(await service.previewRefund(req.validated!.query as PreviewRefundQueryInput));
}

// 201: raising creates the refund and the approval request that must be decided before anything
// is sent.
export async function create(req: Request, res: Response) {
  res.status(201).json(await service.raiseRefund(req.user!.sub, req.user!.roles, req.body, meta(req)));
}

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listRefunds(req.validated!.query as ListRefundsQueryInput));
}

export async function getDetail(req: Request, res: Response) {
  res.status(200).json(await service.getRefund(idParam(req), { id: req.user!.sub, roles: req.user!.roles }));
}

export async function retry(req: Request, res: Response) {
  res.status(200).json(await service.retryRefund(req.user!.sub, idParam(req), { ip: req.ip }));
}

export async function cancel(req: Request, res: Response) {
  res.status(200).json(await service.cancelRefund(req.user!.sub, idParam(req), req.body as CancelRefundInput, { ip: req.ip }));
}
