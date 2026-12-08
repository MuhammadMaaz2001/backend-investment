import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./overviewService";

export async function getForInvestor(_req: Request, res: Response) {
  res.status(200).json(await service.getOverviewForInvestor());
}

export async function getForAdmin(_req: Request, res: Response) {
  res.status(200).json(await service.getOverviewForAdmin());
}

export async function save(req: Request, res: Response) {
  res.status(200).json(await service.saveOverview(auditContextOf(req), req.body));
}

export async function presignImage(req: Request, res: Response) {
  res.status(200).json(await service.presignOverviewImage(auditContextOf(req), req.body));
}
