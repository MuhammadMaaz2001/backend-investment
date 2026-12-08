import { Request, Response } from "express";
import * as service from "./service";
import type { ListApprovalsQueryInput, ListDecidedApprovalsQueryInput, ListMyApprovalsQueryInput, WithdrawApprovalRequestInput } from "./schema";

function requestIdParam(req: Request): string {
  return (req.validated!.params as { id: string }).id;
}

function metaFrom(req: Request) {
  return { ip: req.ip, userAgent: req.get("user-agent") ?? null };
}

export async function raise(req: Request, res: Response) {
  const approvalRequest = await service.raiseApprovalRequest(req.user!.sub, req.user!.roles, req.body, metaFrom(req));
  res.status(201).json({ approvalRequest });
}

export async function listPending(req: Request, res: Response) {
  const query = (req.validated?.query ?? {}) as ListApprovalsQueryInput;
  const approvalRequests = await service.listPendingApprovalsFor(req.user!.sub, req.user!.roles, {
    entityType: query.entityType,
    rfid: query.rfid,
  });
  res.status(200).json({ approvalRequests });
}

export async function getDetail(req: Request, res: Response) {
  const result = await service.getApprovalRequestDetail(req.user!.sub, req.user!.roles, requestIdParam(req));
  res.status(200).json(result);
}

export async function approve(req: Request, res: Response) {
  const approvalRequest = await service.decideApprovalRequest(
    req.user!.sub,
    req.user!.roles,
    requestIdParam(req),
    "approved",
    req.body,
    metaFrom(req),
  );
  res.status(200).json({ approvalRequest });
}

export async function listActions(_req: Request, res: Response) {
  const actions = service.listApprovalActionDescriptions();
  res.status(200).json({ actions });
}

export async function history(req: Request, res: Response) {
  const query = (req.validated?.query ?? {}) as ListDecidedApprovalsQueryInput;
  const result = await service.listDecidedApprovals(req.user!.sub, req.user!.roles, query);
  res.status(200).json(result);
}

export async function reject(req: Request, res: Response) {
  const approvalRequest = await service.decideApprovalRequest(
    req.user!.sub,
    req.user!.roles,
    requestIdParam(req),
    "rejected",
    req.body,
    metaFrom(req),
  );
  res.status(200).json({ approvalRequest });
}

export async function mine(req: Request, res: Response) {
  const query = (req.validated?.query ?? {}) as ListMyApprovalsQueryInput;
  const result = await service.listMyApprovals(req.user!.sub, req.user!.roles, query);
  res.status(200).json(result);
}

export async function withdraw(req: Request, res: Response) {
  const body = (req.body ?? {}) as WithdrawApprovalRequestInput;
  const approvalRequest = await service.withdrawApprovalRequest(req.user!.sub, req.user!.roles, requestIdParam(req), body, metaFrom(req));
  res.status(200).json({ approvalRequest });
}
