import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./adminService";
import * as settlement from "./settlement";
import * as withdrawals from "../withdrawals/service";
import * as reinvestment from "./reinvestment";
import type { ListMaturityQuery, ListRequestsQuery } from "./adminSchema";

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listMaturing(req.validated!.query as ListMaturityQuery));
}

export async function getDetail(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await service.getMaturityDetail(id));
}

export async function sendNotice(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await service.sendMaturityNotice(auditContextOf(req), id));
}

export async function previewSettlement(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await settlement.previewSettlement(id));
}

export async function raiseSettlement(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  const audit = auditContextOf(req);
  const user = req.user!;
  res.status(201).json(await settlement.raiseSettlement({ adminId: audit.actorId, roles: user.roles, ip: audit.ip }, id, req.body));
}

export async function getSettlement(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await settlement.getSettlement(id));
}

export async function raiseWithdrawal(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(201).json(await withdrawals.raiseWithdrawal({ adminId: req.user!.sub, roles: req.user!.roles, ip: req.ip }, id, req.body));
}

const actorOfReq = (req: Request) => ({ adminId: req.user!.sub, roles: req.user!.roles, ip: req.ip });

export async function confirmPlan(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await reinvestment.confirmReinvestmentPlan(actorOfReq(req), id, req.body));
}

export async function listRequests(req: Request, res: Response) {
  res.status(200).json(await reinvestment.listRequests(req.validated!.query as ListRequestsQuery));
}

export async function declineRequest(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await reinvestment.declineRequest(actorOfReq(req), id, (req.body as { note: string }).note));
}

export async function activateReinvestment(req: Request, res: Response) {
  const { newInvestmentId } = req.validated!.params as { newInvestmentId: string };
  res.status(201).json(await reinvestment.raiseReinvestmentActivation(actorOfReq(req), newInvestmentId));
}
