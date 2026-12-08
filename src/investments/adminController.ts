import { Request, Response } from "express";
import * as service from "./adminService";
import * as documents from "./adminDocuments";
import { auditContextOf } from "../lib/auditLog";
import type { ListInvestmentsAdminQueryInput } from "./adminSchema";

function investmentIdParam(req: Request): string {
  return (req.validated!.params as { id: string }).id;
}

export async function list(req: Request, res: Response) {
  const query = req.validated!.query as ListInvestmentsAdminQueryInput;
  const result = await service.listInvestmentsAdmin(query);
  res.status(200).json(result);
}

export async function getDetail(req: Request, res: Response) {
  const result = await service.getInvestmentAdmin(investmentIdParam(req), req.user!.roles);
  res.status(200).json(result);
}

export async function downloadSignedAgreement(req: Request, res: Response) {
  const result = await service.getSignedAgreementDownloadUrl(req.user!.sub, investmentIdParam(req), { ip: req.ip });
  res.status(200).json(result);
}

export async function listDocuments(req: Request, res: Response) {
  const result = await documents.listInvestmentDocumentsAdmin(investmentIdParam(req), req.user!.roles);
  res.status(200).json(result);
}

export async function downloadDocument(req: Request, res: Response) {
  const { id, documentId } = req.validated!.params as { id: string; documentId: string };
  const result = await documents.getInvestmentDocumentDownloadAdmin({ ...auditContextOf(req), roles: req.user!.roles }, id, documentId);
  // A link to a personal document: never let a shared cache keep a copy.
  res.set("Cache-Control", "no-store");
  res.status(200).json(result);
}
