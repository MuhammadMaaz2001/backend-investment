import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./adminService";
import type { ListClosuresQuery } from "./schema";

const idOf = (req: Request) => (req.validated!.params as { id: string }).id;

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listClosureRequests(req.validated!.query as ListClosuresQuery));
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await service.getClosureRequest(auditContextOf(req), idOf(req)));
}

export async function approve(req: Request, res: Response) {
  res.status(200).json(await service.approveClosure(auditContextOf(req), idOf(req)));
}

export async function reject(req: Request, res: Response) {
  res.status(200).json(await service.rejectClosure(auditContextOf(req), idOf(req), req.body));
}
