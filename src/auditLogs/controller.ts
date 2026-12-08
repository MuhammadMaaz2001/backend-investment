import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./service";
import type { AuditLogFilters, ListAuditLogsQuery } from "./schema";

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listAuditLogs(req.validated!.query as ListAuditLogsQuery));
}

export function actions(_req: Request, res: Response) {
  res.status(200).json(service.listAuditActions());
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await service.getAuditLog((req.validated!.params as { id: string }).id));
}

export async function exportCsv(req: Request, res: Response) {
  const result = await service.exportAuditLogs(auditContextOf(req), req.validated!.query as AuditLogFilters);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="audit-log-${stamp}.csv"`);
  // The cap, stated, so a screen can warn that the file is not the whole answer (these are listed in the CORS exposed headers).
  res.setHeader("X-Export-Row-Count", String(result.rowCount));
  res.setHeader("X-Export-Row-Limit", String(result.limit));
  res.setHeader("X-Export-Total-Matching", String(result.totalMatching));
  res.setHeader("X-Export-Truncated", String(result.truncated));
  res.send(result.csv);
}
