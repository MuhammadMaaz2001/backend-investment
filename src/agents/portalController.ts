import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as portal from "./portal";
import { agentBankRequirements, cancelAgentBankChange, confirmAgentBankChange, getOwnAgentBank, resendAgentBankChangeCode, submitAgentBankChange } from "./bank";
import type { ListNotesQueryInput, ListOwnCommissionsQueryInput, ListOwnInvestorsQueryInput, ListOwnPaymentsQueryInput } from "./portalSchema";

const idParam = (req: Request) => (req.validated!.params as { id: string }).id;
const userId = (req: Request) => req.user!.sub;

export async function me(req: Request, res: Response) {
  res.status(200).json({ agent: await portal.getOwnProfile(userId(req)) });
}
export async function dashboard(req: Request, res: Response) {
  res.status(200).json(await portal.getOwnDashboard(userId(req)));
}
export async function pipeline(req: Request, res: Response) {
  res.status(200).json(await portal.getOwnPipeline(userId(req)));
}
export async function investors(req: Request, res: Response) {
  res.status(200).json(await portal.listOwnInvestors(userId(req), req.validated!.query as ListOwnInvestorsQueryInput));
}
export async function investor(req: Request, res: Response) {
  res.status(200).json(await portal.getOwnInvestor(userId(req), idParam(req)));
}
export async function commissions(req: Request, res: Response) {
  res.status(200).json(await portal.listOwnCommissions(userId(req), req.validated!.query as ListOwnCommissionsQueryInput));
}
export async function commission(req: Request, res: Response) {
  res.status(200).json(await portal.getOwnCommission(userId(req), idParam(req)));
}
export async function debts(req: Request, res: Response) {
  res.status(200).json(await portal.listOwnDebts(userId(req)));
}
export async function payments(req: Request, res: Response) {
  res.status(200).json(await portal.listOwnPayments(userId(req), req.validated!.query as ListOwnPaymentsQueryInput));
}
export async function payment(req: Request, res: Response) {
  res.status(200).json(await portal.getOwnPayment(userId(req), idParam(req)));
}

export async function listNotes(req: Request, res: Response) {
  res.status(200).json(await portal.listOwnNotes(userId(req), req.validated!.query as ListNotesQueryInput));
}
export async function createNote(req: Request, res: Response) {
  res.status(201).json(await portal.createOwnNote(userId(req), req.body));
}
export async function updateNote(req: Request, res: Response) {
  res.status(200).json(await portal.updateOwnNote(userId(req), idParam(req), req.body));
}
export async function deleteNote(req: Request, res: Response) {
  await portal.deleteOwnNote(userId(req), idParam(req));
  res.status(204).end();
}

// ---- the agent's own bank account (the agent is resolved from the session, never from the request)

async function ownCtx(req: Request) {
  const agent = await portal.resolveOwnAgent(userId(req));
  return { agentId: agent.id, userId: userId(req), ip: auditContextOf(req).ip };
}
export async function bankAccount(req: Request, res: Response) {
  const agent = await portal.resolveOwnAgent(userId(req));
  res.status(200).json(await getOwnAgentBank(agent.id));
}
export async function bankRequirements(req: Request, res: Response) {
  await portal.resolveOwnAgent(userId(req));
  res.status(200).json(agentBankRequirements((req.validated!.query as { country: string }).country));
}
export async function submitBank(req: Request, res: Response) {
  const outcome = await submitAgentBankChange(await ownCtx(req), req.body);
  res.status(outcome.status === "pending_confirmation" ? 202 : 200).json({ outcome });
}
export async function confirmBank(req: Request, res: Response) {
  const { changeId } = req.validated!.params as { changeId: string };
  res.status(200).json(await confirmAgentBankChange(await ownCtx(req), changeId, (req.body as { code: string }).code));
}
export async function cancelBank(req: Request, res: Response) {
  const { changeId } = req.validated!.params as { changeId: string };
  res.status(200).json(await cancelAgentBankChange(await ownCtx(req), changeId));
}
export async function resendBank(req: Request, res: Response) {
  const { changeId } = req.validated!.params as { changeId: string };
  res.status(200).json(await resendAgentBankChangeCode(await ownCtx(req), changeId));
}
