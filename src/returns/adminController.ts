import { Request, Response } from "express";
import * as periods from "./periods";
import * as reversal from "./reversal";
import * as reads from "./reads";
import { suggestNextPeriod } from "./nextPeriod";
import { getPeriodsDue } from "./periodsDue";
import type { ListPeriodsQueryInput, NextPeriodQueryInput } from "./adminSchema";

// Controllers never touch Prisma: everything goes through the services.

const idParam = (req: Request) => (req.validated!.params as { id: string }).id;
const meta = (req: Request) => ({ ip: req.ip ?? null, userAgent: req.get("user-agent") ?? null });
const actor = (req: Request) => ({ id: req.user!.sub, roles: req.user!.roles });

export async function createPeriod(req: Request, res: Response) {
  res.status(201).json(await periods.createPeriod(req.user!.sub, req.body, meta(req)));
}
export async function updatePeriod(req: Request, res: Response) {
  res.status(200).json(await periods.updatePeriod(req.user!.sub, idParam(req), req.body, meta(req)));
}
export async function deletePeriod(req: Request, res: Response) {
  await periods.deletePeriod(req.user!.sub, idParam(req), meta(req));
  res.status(204).end();
}
export async function listPeriods(req: Request, res: Response) {
  res.status(200).json(await periods.listPeriods(req.validated!.query as ListPeriodsQueryInput));
}
export async function nextPeriod(req: Request, res: Response) {
  res.status(200).json(await suggestNextPeriod((req.validated!.query as NextPeriodQueryInput).packageId));
}
export async function periodsDue(_req: Request, res: Response) {
  res.status(200).json(await getPeriodsDue());
}
export async function getPeriod(req: Request, res: Response) {
  res.status(200).json(await periods.getPeriod(idParam(req)));
}
export async function getPreview(req: Request, res: Response) {
  res.status(200).json(await periods.getPreview(idParam(req)));
}
export async function raisePeriod(req: Request, res: Response) {
  res.status(201).json(await periods.raisePeriod(actor(req), idParam(req), req.body, meta(req)));
}
export async function reversePeriod(req: Request, res: Response) {
  res.status(201).json(await reversal.raiseReversal(actor(req), idParam(req), req.body, meta(req)));
}
export async function balancesCheck(_req: Request, res: Response) {
  res.status(200).json(await reads.checkReturnBalances());
}
export async function investmentReturns(req: Request, res: Response) {
  res.status(200).json(await reads.getInvestmentReturns(idParam(req)));
}
export async function setRoiRange(req: Request, res: Response) {
  res.status(200).json(await reads.setMissingRoiRange(req.user!.sub, idParam(req), req.body, meta(req)));
}
