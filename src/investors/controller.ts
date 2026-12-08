import { Request, Response } from "express";
import * as service from "./service";

export async function getAgreementProfile(req: Request, res: Response) {
  const investor = await service.resolveOwnInvestorProfile(req.user!.sub);
  const result = await service.getAgreementProfile(investor.id);
  res.status(200).json(result);
}

export async function updateAgreementProfile(req: Request, res: Response) {
  const investor = await service.resolveOwnInvestorProfile(req.user!.sub);
  // Never log req.body here (or anywhere else in this module) — it may carry a passport/ID
  // number or bank details. Nothing in this handler does; keep it that way on future edits.
  const result = await service.updateAgreementProfile(investor.id, req.body, { ip: req.ip ?? null });
  res.status(200).json(result);
}
