import { Request, Response } from "express";
import { auditContextOf } from "../../lib/auditLog";
import { adminPerformanceView, investorPerformanceView, raisePerformanceYear } from "./service";
import { performanceSettingsView, savePerformanceSettings } from "./settings";
import type { SavePerformanceSettingsInput } from "./schema";

const params = (req: Request) => req.validated!.params as { id: string; year?: number };

export async function adminView(req: Request, res: Response) {
  res.status(200).json(await adminPerformanceView(params(req).id));
}

export async function raise(req: Request, res: Response) {
  const p = params(req);
  const ctx = auditContextOf(req);
  res.status(201).json(await raisePerformanceYear({ id: ctx.actorId, roles: req.user!.roles }, p.id, p.year!, { ...ctx, userAgent: req.get("user-agent") ?? null }));
}

export async function investorView(req: Request, res: Response) {
  res.status(200).json(await investorPerformanceView(params(req).id, req.user!.sub));
}

export async function getSettings(_req: Request, res: Response) {
  res.status(200).json(await performanceSettingsView());
}

export async function saveSettings(req: Request, res: Response) {
  res.status(200).json(await savePerformanceSettings(auditContextOf(req), req.body as SavePerformanceSettingsInput));
}
