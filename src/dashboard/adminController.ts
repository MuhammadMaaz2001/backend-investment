import { Request, Response } from "express";
import { getAdminDashboard } from "./adminService";
import { getAdminStats } from "./stats";

export async function get(req: Request, res: Response) {
  res.status(200).json(await getAdminDashboard(req.user!.sub, req.user!.roles));
}

export async function stats(req: Request, res: Response) {
  res.status(200).json(await getAdminStats(req.user!.roles));
}
