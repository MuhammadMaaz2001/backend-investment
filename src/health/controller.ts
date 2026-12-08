import type { Request, Response } from "express";
import { checkHealth } from "./service";

/** GET /health: no authentication, for the load balancer, Docker and uptime checks. 200 when everything answers, else 503. */
export async function health(_req: Request, res: Response) {
  const report = await checkHealth();
  res.status(report.status === "ok" ? 200 : 503).json(report);
}
