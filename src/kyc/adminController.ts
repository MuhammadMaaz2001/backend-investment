import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as adminService from "./adminService";
import * as documentRequests from "./documentRequests";
import { QueueQueryInput } from "./adminSchema";

function metaOf(req: Request) {
  return { ip: req.ip, userAgent: req.get("user-agent") ?? null };
}

function actorOf(req: Request) {
  return { id: req.user!.sub, roles: req.user!.roles };
}

function kycIdParam(req: Request): string {
  return (req.validated!.params as { kycId: string }).kycId;
}

// C1
export async function queue(req: Request, res: Response) {
  const input = req.validated!.query as QueueQueryInput;
  const result = await adminService.getQueue(input);
  res.status(200).json(result);
}

// C2
export async function getCase(req: Request, res: Response) {
  const result = await adminService.getCase(kycIdParam(req), auditContextOf(req));
  res.status(200).json(result);
}

// C3
export async function recordScreening(req: Request, res: Response) {
  const result = await adminService.recordScreening(kycIdParam(req), actorOf(req), req.body, metaOf(req));
  res.status(201).json(result);
}

// C4
export async function recordDecision(req: Request, res: Response) {
  const result = await adminService.recordDecision(kycIdParam(req), actorOf(req), metaOf(req), req.body);
  res.status(200).json(result);
}

// C5
export async function updateDocumentStatus(req: Request, res: Response) {
  const { kycId, documentId } = req.validated!.params as { kycId: string; documentId: string };
  const result = await adminService.updateDocumentStatus(kycId, documentId, req.user!.sub, req.body, metaOf(req));
  res.status(200).json(result);
}

// C3b
export async function changeScreeningResult(req: Request, res: Response) {
  const { kycId, screeningResultId } = req.validated!.params as { kycId: string; screeningResultId: string };
  const result = await adminService.changeScreeningResult(
    kycId,
    screeningResultId,
    req.user!.sub,
    req.user!.roles,
    req.body,
    metaOf(req),
  );
  res.status(200).json(result);
}

// Risk-level override
export async function overrideRiskLevel(req: Request, res: Response) {
  const result = await adminService.overrideRiskLevel(kycIdParam(req), req.user!.sub, req.user!.roles, req.body, metaOf(req));
  res.status(200).json(result);
}

// Document requests on an approved case (kyc/documentRequests.ts)
export async function createDocumentRequest(req: Request, res: Response) {
  const result = await documentRequests.createDocumentRequest(kycIdParam(req), actorOf(req), req.body, auditContextOf(req));
  res.status(201).json(result);
}

export async function listDocumentRequests(req: Request, res: Response) {
  const result = await documentRequests.listCaseDocumentRequests(kycIdParam(req));
  res.status(200).json(result);
}

export async function cancelDocumentRequest(req: Request, res: Response) {
  const { kycId, requestId } = req.validated!.params as { kycId: string; requestId: string };
  const result = await documentRequests.cancelDocumentRequest(kycId, requestId, actorOf(req), req.body, auditContextOf(req));
  res.status(200).json(result);
}
