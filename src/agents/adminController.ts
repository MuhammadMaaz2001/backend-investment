import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./service";
import * as reads from "./adminReads";
import { requestAgentLink } from "./referral";
import { openConsentDocument, presignConsentDocument } from "./consentDocument";
import { getAgentBankForAdmin } from "./bank";
import type { ListAgentInvestorsQueryInput, ListAgentsQueryInput, ListLinksQueryInput } from "./adminSchema";

const idParam = (req: Request) => (req.validated!.params as { id: string }).id;

export async function list(req: Request, res: Response) {
  res.status(200).json(await reads.listAgents(req.validated!.query as ListAgentsQueryInput));
}

export async function get(req: Request, res: Response) {
  res.status(200).json({ agent: await reads.getAgent(idParam(req)) });
}

export async function invite(req: Request, res: Response) {
  const id = await service.inviteAgent(req.user!.sub, req.body, req.ip);
  res.status(201).json({ agent: await reads.getAgent(id) });
}

export async function reinvite(req: Request, res: Response) {
  await service.reinviteAgent(req.user!.sub, idParam(req), req.ip);
  res.status(200).json({ agent: await reads.getAgent(idParam(req)) });
}

export async function deactivate(req: Request, res: Response) {
  await service.deactivateAgent(req.user!.sub, idParam(req), req.ip);
  res.status(200).json({ agent: await reads.getAgent(idParam(req)) });
}

export async function reactivate(req: Request, res: Response) {
  await service.reactivateAgent(req.user!.sub, idParam(req), req.ip);
  res.status(200).json({ agent: await reads.getAgent(idParam(req)) });
}

export async function setLicence(req: Request, res: Response) {
  await service.setLicence(req.user!.sub, idParam(req), req.body, req.ip);
  res.status(200).json({ agent: await reads.getAgent(idParam(req)) });
}

export async function lapse(req: Request, res: Response) {
  await service.lapseAgent(req.user!.sub, idParam(req), req.body, req.ip);
  res.status(200).json({ agent: await reads.getAgent(idParam(req)) });
}

export async function reinstate(req: Request, res: Response) {
  await service.reinstateAgent(req.user!.sub, idParam(req), req.body, req.ip);
  res.status(200).json({ agent: await reads.getAgent(idParam(req)) });
}

export async function investors(req: Request, res: Response) {
  res.status(200).json(await reads.listAgentInvestors(idParam(req), req.validated!.query as ListAgentInvestorsQueryInput));
}

export async function capability(req: Request, res: Response) {
  res.status(200).json(await reads.listCapabilityPeriods(idParam(req)));
}

export async function lapseHistory(req: Request, res: Response) {
  res.status(200).json(await reads.listLapseHistory(idParam(req)));
}

export async function bankAccount(req: Request, res: Response) {
  res.status(200).json(await getAgentBankForAdmin(idParam(req)));
}

export async function listLinks(req: Request, res: Response) {
  res.status(200).json(await reads.listLinks(req.validated!.query as ListLinksQueryInput));
}

export async function presignConsent(req: Request, res: Response) {
  res.status(200).json(await presignConsentDocument(req.user!.sub, req.body));
}

export async function consentDocument(req: Request, res: Response) {
  const ctx = auditContextOf(req);
  res.status(200).json(await openConsentDocument({ id: ctx.actorId, ip: ctx.ip }, (req.validated!.params as { linkId: string }).linkId));
}

export async function requestLink(req: Request, res: Response) {
  const ctx = auditContextOf(req);
  const result = await requestAgentLink({ id: ctx.actorId, roles: req.user!.roles }, req.body, { ip: ctx.ip, userAgent: req.get("user-agent") ?? null });
  res.status(201).json(result);
}
