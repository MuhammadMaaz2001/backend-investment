import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import { enqueueStatementBuild } from "../jobs/statementBatches";
import { createCorrectionBatch, createFollowUpBatch, createMonthlyBatch, createPeriodicBatch, discardBatch, excludeItem, previewItem, raiseBatch, regenerateBatch, regenerateItem, reopenBatch, type BatchActor, type ItemRef } from "./batches";
import * as reads from "./adminReads";
import type { ListBatchItemsQuery, ListBatchesQuery } from "./adminSchema";

const idParam = (req: Request) => (req.validated!.params as { id: string }).id;
const actorOf = (req: Request): BatchActor => {
  const ctx = auditContextOf(req);
  return { id: ctx.actorId, roles: req.user!.roles, ip: ctx.ip };
};

export async function list(req: Request, res: Response) {
  res.status(200).json(await reads.listBatches(req.validated!.query as ListBatchesQuery));
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await reads.getBatch(idParam(req)));
}

export async function items(req: Request, res: Response) {
  res.status(200).json(await reads.listItems(idParam(req), req.validated!.query as ListBatchItemsQuery));
}

/**
 * Builds a finished month's statements, or a finished week's quarterly and annual ones, now (what the jobs do): the batch is made and its build queued;
 * 202 because it fills in the background.
 */
export async function build(req: Request, res: Response) {
  const body = req.body as { month?: string; week?: string };
  const batch = body.week ? await createPeriodicBatch(actorOf(req), body.week) : await createMonthlyBatch(actorOf(req), body.month!);
  await enqueueStatementBuild(batch.id, batch.generation);
  res.status(202).json(await reads.getBatch(batch.id));
}

export async function regenerate(req: Request, res: Response) {
  const actor = actorOf(req);
  const ref = req.body as ItemRef;
  if (ref.investorId || ref.itemId) {
    const outcome = await regenerateItem(actor, idParam(req), { investorId: ref.investorId, itemId: ref.itemId });
    res.status(200).json({ outcome, ...(await reads.getBatch(idParam(req))) });
    return;
  }
  const batch = await regenerateBatch(actor, idParam(req));
  await enqueueStatementBuild(batch.id, batch.generation);
  res.status(202).json(await reads.getBatch(batch.id));
}

export async function exclude(req: Request, res: Response) {
  const { investorId, itemId, reason } = req.body as ItemRef & { reason: string };
  await excludeItem(actorOf(req), idParam(req), { investorId, itemId }, reason);
  res.status(200).json(await reads.getBatch(idParam(req)));
}

export async function reopen(req: Request, res: Response) {
  await reopenBatch(actorOf(req), idParam(req));
  res.status(200).json(await reads.getBatch(idParam(req)));
}

export async function raise(req: Request, res: Response) {
  await raiseBatch(actorOf(req), idParam(req));
  res.status(200).json(await reads.getBatch(idParam(req)));
}

export async function discard(req: Request, res: Response) {
  await discardBatch(actorOf(req), idParam(req));
  res.status(200).json(await reads.getBatch(idParam(req)));
}

export async function followUp(req: Request, res: Response) {
  const batch = await createFollowUpBatch(actorOf(req), idParam(req));
  res.status(201).json(await reads.getBatch(batch.id));
}

export async function corrections(req: Request, res: Response) {
  const batch = await createCorrectionBatch(actorOf(req), (req.body as { corrections: { statementId: string; reason: string }[] }).corrections);
  res.status(201).json(await reads.getBatch(batch.id));
}

export async function download(req: Request, res: Response) {
  const params = req.validated!.params as { id: string; itemId: string };
  res.status(200).json(await previewItem(actorOf(req), params.id, params.itemId));
}
