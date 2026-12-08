import { Request, Response } from "express";
import * as service from "./service";
import { listMyDocumentRequests } from "./documentRequests";

// B1
export async function getMe(req: Request, res: Response) {
  const result = await service.getMyKyc(req.user!.sub);
  res.status(200).json(result);
}

// B2
export async function basicInfo(req: Request, res: Response) {
  const result = await service.updateBasicInfo(req.user!.sub, req.body);
  res.status(200).json(result);
}

// B3
export async function investorType(req: Request, res: Response) {
  const result = await service.setInvestorType(req.user!.sub, req.body);
  res.status(200).json(result);
}

// B4a
export async function individualDetails(req: Request, res: Response) {
  const result = await service.upsertIndividualDetails(req.user!.sub, req.body);
  res.status(200).json(result);
}

// B4b
export async function company(req: Request, res: Response) {
  const result = await service.upsertCompany(req.user!.sub, req.body);
  res.status(200).json(result);
}

// B8
export async function sourceOfFunds(req: Request, res: Response) {
  const result = await service.upsertSourceOfFunds(req.user!.sub, req.body);
  res.status(200).json(result);
}

// B9
export async function submit(req: Request, res: Response) {
  const result = await service.submit(req.user!.sub, req.body);
  res.status(200).json(result);
}

// B11
export async function restart(req: Request, res: Response) {
  const result = await service.restart(req.user!.sub);
  res.status(200).json(result);
}

// The documents compliance has asked for on an approved case (kyc/documentRequests.ts)
export async function myDocumentRequests(req: Request, res: Response) {
  const result = await listMyDocumentRequests(req.user!.sub);
  res.status(200).json(result);
}
