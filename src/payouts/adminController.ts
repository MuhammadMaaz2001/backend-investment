import { Request, Response } from "express";
import { buildPayoutBatch } from "./builder";
import { raiseBatch } from "./batches";
import * as lines from "./lines";
import * as reads from "./reads";
import * as settings from "./settings";
import type { ListBatchesQueryInput, ListLinesQueryInput, ListWaitingQueryInput } from "./adminSchema";

// Controllers never touch Prisma: everything goes through the services.

const idParam = (req: Request) => (req.validated!.params as { id: string }).id;
const meta = (req: Request) => ({ ip: req.ip ?? null, userAgent: req.get("user-agent") ?? null });
const actor = (req: Request) => ({ id: req.user!.sub, roles: req.user!.roles });

export async function buildNow(req: Request, res: Response) {
  // No date can be given: a build is always as of today. (The dev script is the only place a date is overridden.)
  const { batchId, ...result } = await buildPayoutBatch({ source: "manual", actorId: req.user!.sub });
  res.status(200).json({ batch: batchId ? await reads.batchViewById(batchId) : null, result: { linesCreated: result.linesCreated, linesUpdated: result.linesUpdated, newlyHeld: result.newlyHeld, belowMinimum: result.belowMinimum, waitingForPeriod: result.waitingForPeriod } });
}
export async function listBatches(req: Request, res: Response) {
  res.status(200).json(await reads.listBatches(req.validated!.query as ListBatchesQueryInput));
}
export async function getBatch(req: Request, res: Response) {
  res.status(200).json(await reads.getBatch(idParam(req)));
}
export async function raise(req: Request, res: Response) {
  res.status(201).json(await raiseBatch(actor(req), idParam(req), req.body, meta(req)));
}
export async function listLines(req: Request, res: Response) {
  res.status(200).json(await reads.listLines(req.validated!.query as ListLinesQueryInput));
}
export async function getLine(req: Request, res: Response) {
  res.status(200).json(await reads.getLine(idParam(req)));
}
export async function holdLine(req: Request, res: Response) {
  res.status(200).json(await lines.holdLine(req.user!.sub, req.user!.roles, idParam(req), req.body, meta(req)));
}
export async function releaseLine(req: Request, res: Response) {
  res.status(200).json(await lines.releaseLine(req.user!.sub, req.user!.roles, idParam(req), req.body, meta(req)));
}
export async function retryLine(req: Request, res: Response) {
  res.status(200).json(await lines.retryLine(req.user!.sub, idParam(req), meta(req)));
}
export async function requeueLine(req: Request, res: Response) {
  res.status(200).json(await lines.requeueLine(req.user!.sub, idParam(req), req.body, meta(req)));
}
export async function listWaiting(req: Request, res: Response) {
  res.status(200).json(await reads.listWaiting(req.validated!.query as ListWaitingQueryInput));
}
export async function getSettings(_req: Request, res: Response) {
  res.status(200).json(await settings.settingsForRead());
}
export async function setMinimum(req: Request, res: Response) {
  res.status(200).json(await settings.updateMinimumPayout(actor(req), req.body.minimumPayout, meta(req)));
}
export async function setSending(req: Request, res: Response) {
  res.status(200).json(await settings.setPayoutSending(actor(req), req.body.enabled, req.body.reason, meta(req)));
}
