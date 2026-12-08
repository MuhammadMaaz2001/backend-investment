import { Request, Response } from "express";
import * as service from "./service";
import { proposeUnmatch } from "./unmatch";
import { findStuckPaymentRecords } from "./stuckRecords";
import { listReverseFindings } from "./reverseReconciliation";
import type { ListReconciliationsQueryInput, ListReverseFindingsQueryInput } from "./schema";

function reconciliationIdParam(req: Request): string {
  return (req.validated!.params as { id: string }).id;
}

export async function list(req: Request, res: Response) {
  const query = req.validated!.query as ListReconciliationsQueryInput;
  const result = await service.listReconciliations(query);
  res.status(200).json(result);
}

export async function stuckRecords(_req: Request, res: Response) {
  res.status(200).json(await findStuckPaymentRecords());
}

export async function reverseReconciliation(req: Request, res: Response) {
  res.status(200).json(await listReverseFindings(req.validated!.query as ListReverseFindingsQueryInput));
}

export async function getDetail(req: Request, res: Response) {
  const result = await service.getReconciliation(reconciliationIdParam(req));
  res.status(200).json(result);
}

// Slice 3's manual-match maker-checker task: this no longer applies the match immediately — it
// raises a "reconciliation:manual_match" approval request (a DIFFERENT admin must confirm it via
// the generic POST /admin/approvals/:id/approve before the deposit posts). 201, not 200 — this
// creates a new resource (the pending approval request), same status code the generic
// POST /admin/approvals raise endpoint already uses.
export async function resolve(req: Request, res: Response) {
  const result = await service.proposeManualMatch(req.user!.sub, req.user!.roles, reconciliationIdParam(req), req.body.investmentId, {
    ip: req.ip,
    userAgent: req.get("user-agent") ?? null,
  });
  res.status(201).json(result);
}

// Proposes taking a matched deposit back off its investment — a "reconciliation:unmatch" approval
// request, confirmed by a different admin (or executed at once when the super admin proposes).
export async function unmatch(req: Request, res: Response) {
  const result = await proposeUnmatch(req.user!.sub, req.user!.roles, reconciliationIdParam(req), req.body.note, {
    ip: req.ip,
    userAgent: req.get("user-agent") ?? null,
  });
  res.status(201).json(result);
}
