import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as reads from "./reads";
import { settingsForRead, updateCommissionSettings } from "./settings";
import { replaceTiers, tiersForRead } from "./tiers";
import { buildCommissionBatch, raiseCommissionBatch } from "./batches";
import { holdPayment, releasePayment, requeuePayment, retryPayment } from "./paymentActions";
import { writeOffDebt } from "./debts";
import type { ListAssessmentsQueryInput, ListBatchesQueryInput, ListCommissionsQueryInput, ListDebtsQueryInput, ListPaymentsQueryInput } from "./schema";

const idParam = (req: Request) => (req.validated!.params as { id: string }).id;
const actorOf = (req: Request) => ({ id: req.user!.sub, roles: req.user!.roles });

export async function getSettings(_req: Request, res: Response) {
  res.status(200).json({ settings: await settingsForRead() });
}
export async function putSettings(req: Request, res: Response) {
  res.status(200).json({ settings: await updateCommissionSettings(actorOf(req), req.body, { ip: auditContextOf(req).ip }) });
}
export async function getTiers(_req: Request, res: Response) {
  res.status(200).json(await tiersForRead());
}
export async function putTiers(req: Request, res: Response) {
  res.status(200).json(await replaceTiers(actorOf(req), req.body, { ip: auditContextOf(req).ip }));
}

export async function listCommissions(req: Request, res: Response) {
  res.status(200).json(await reads.listCommissions(req.validated!.query as ListCommissionsQueryInput));
}
export async function getCommission(req: Request, res: Response) {
  res.status(200).json(await reads.getCommission(idParam(req)));
}
export async function listAssessments(req: Request, res: Response) {
  res.status(200).json(await reads.listAssessments(req.validated!.query as ListAssessmentsQueryInput));
}

export async function listBatches(req: Request, res: Response) {
  res.status(200).json(await reads.listBatches(req.validated!.query as ListBatchesQueryInput));
}
export async function getBatch(req: Request, res: Response) {
  res.status(200).json(await reads.getBatch(idParam(req)));
}
export async function buildBatch(req: Request, res: Response) {
  // No date is read from the request: a build is always for today.
  res.status(200).json(await buildCommissionBatch({ source: "manual", actorId: req.user!.sub }));
}
export async function raiseBatch(req: Request, res: Response) {
  const ctx = auditContextOf(req);
  res.status(201).json(await raiseCommissionBatch(actorOf(req), idParam(req), req.body, { ip: ctx.ip, userAgent: req.get("user-agent") ?? null }));
}

export async function listPayments(req: Request, res: Response) {
  res.status(200).json(await reads.listPayments(req.validated!.query as ListPaymentsQueryInput));
}
export async function getPayment(req: Request, res: Response) {
  res.status(200).json(await reads.getPayment(idParam(req)));
}
export async function hold(req: Request, res: Response) {
  await holdPayment(req.user!.sub, idParam(req), req.body, { ip: auditContextOf(req).ip });
  res.status(200).json(await reads.getPayment(idParam(req)));
}
export async function release(req: Request, res: Response) {
  await releasePayment(req.user!.sub, req.user!.roles, idParam(req), req.body, { ip: auditContextOf(req).ip });
  res.status(200).json(await reads.getPayment(idParam(req)));
}
export async function retry(req: Request, res: Response) {
  await retryPayment(req.user!.sub, idParam(req), { ip: auditContextOf(req).ip });
  res.status(200).json(await reads.getPayment(idParam(req)));
}
export async function requeue(req: Request, res: Response) {
  await requeuePayment(req.user!.sub, idParam(req), req.body, { ip: auditContextOf(req).ip });
  res.status(200).json(await reads.getPayment(idParam(req)));
}

export async function listDebts(req: Request, res: Response) {
  res.status(200).json(await reads.listDebts(req.validated!.query as ListDebtsQueryInput));
}
export async function writeOff(req: Request, res: Response) {
  await writeOffDebt(actorOf(req), idParam(req), req.body, { ip: auditContextOf(req).ip });
  res.status(200).json(await reads.getDebt(idParam(req)));
}
