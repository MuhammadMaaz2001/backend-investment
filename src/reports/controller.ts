import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import { downloadReportFile, getReport, listKinds, listReports, requestReport, type ListReportsQuery, type RequestReportInput } from "./service";

const actorOf = (req: Request) => {
  const ctx = auditContextOf(req);
  return { id: ctx.actorId, roles: req.user!.roles, ip: ctx.ip };
};

export async function kinds(req: Request, res: Response) {
  res.status(200).json(listKinds(req.user!.roles));
}

export async function list(req: Request, res: Response) {
  res.status(200).json(await listReports(req.validated!.query as ListReportsQuery, req.user!.roles));
}

/** 202: the report is made in the background; read it by its id until it is ready. */
export async function request(req: Request, res: Response) {
  res.status(202).json(await requestReport(actorOf(req), req.body as RequestReportInput));
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await getReport((req.validated!.params as { id: string }).id, req.user!.roles));
}

export async function download(req: Request, res: Response) {
  const params = req.validated!.params as { id: string; fileId: string };
  res.status(200).json(await downloadReportFile(actorOf(req), params.id, params.fileId));
}
