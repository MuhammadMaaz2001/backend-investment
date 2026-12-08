import { Request, Response } from "express";
import * as service from "./service";
import * as reinvestment from "./reinvestment";
import * as earlyExit from "./earlyExit";
import type { MaturityRequestInput } from "./schema";

const idOf = (req: Request) => (req.validated!.params as { id: string }).id;

export async function get(req: Request, res: Response) {
  res.status(200).json(await service.getOwnMaturity(req.user!.sub, idOf(req)));
}

export async function request(req: Request, res: Response) {
  const result = await service.requestMaturityOption(req.user!.sub, idOf(req), req.body as MaturityRequestInput, { ip: req.ip });
  res.status(result.created ? 201 : 200).json({ request: result.request, alreadyOpen: result.alreadyOpen });
}

export async function cancel(req: Request, res: Response) {
  res.status(200).json(await service.cancelMaturityRequest(req.user!.sub, idOf(req), { ip: req.ip }));
}

export async function commitReinvestment(req: Request, res: Response) {
  const result = await reinvestment.commitReinvestment(req.user!.sub, idOf(req), req.body, { ip: req.ip });
  res.status(result.resumed ? 200 : 201).json({ investment: result.investment, resumed: result.resumed });
}

export async function getEarlyExit(req: Request, res: Response) {
  res.status(200).json(await earlyExit.getOwnEarlyExit(req.user!.sub, idOf(req)));
}

export async function requestEarlyExit(req: Request, res: Response) {
  const result = await earlyExit.requestEarlyExit(req.user!.sub, idOf(req), req.body, { ip: req.ip });
  res.status(result.created ? 201 : 200).json({ request: result.request, alreadyOpen: result.alreadyOpen });
}

export async function cancelEarlyExit(req: Request, res: Response) {
  res.status(200).json(await earlyExit.cancelEarlyExit(req.user!.sub, idOf(req), { ip: req.ip }));
}
