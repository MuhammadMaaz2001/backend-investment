import { Request, Response } from "express";
import * as service from "./service";
import type { ListWithdrawalsQuery } from "./adminSchema";

const idOf = (req: Request) => (req.validated!.params as { id: string }).id;

export async function raise(req: Request, res: Response) {
  res.status(201).json(await service.raiseWithdrawal({ adminId: req.user!.sub, roles: req.user!.roles, ip: req.ip }, idOf(req), req.body));
}

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listWithdrawals(req.validated!.query as ListWithdrawalsQuery));
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await service.getWithdrawal(idOf(req)));
}

export async function hold(req: Request, res: Response) {
  res.status(200).json(await service.holdWithdrawal(req.user!.sub, idOf(req), req.body, { ip: req.ip }));
}

export async function release(req: Request, res: Response) {
  res.status(200).json(await service.releaseWithdrawal(req.user!.sub, idOf(req), req.body, { ip: req.ip }));
}

export async function retry(req: Request, res: Response) {
  res.status(200).json(await service.retryWithdrawal(req.user!.sub, idOf(req), { ip: req.ip }));
}

export async function cancel(req: Request, res: Response) {
  res.status(200).json(await service.cancelWithdrawal(req.user!.sub, idOf(req), req.body, { ip: req.ip }));
}
