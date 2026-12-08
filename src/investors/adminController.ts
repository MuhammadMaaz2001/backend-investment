import { Request, Response } from "express";
import { getInvestorSummaryAdmin, listInvestorsAdmin } from "./adminService";
import type { ListInvestorsAdminQueryInput } from "./adminSchema";

export async function list(req: Request, res: Response) {
  res.status(200).json(await listInvestorsAdmin(req.validated!.query as ListInvestorsAdminQueryInput));
}

export async function getSummary(req: Request, res: Response) {
  res.status(200).json(await getInvestorSummaryAdmin((req.validated!.params as { investorId: string }).investorId));
}
