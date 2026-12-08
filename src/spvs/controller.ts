import { Request, Response } from "express";
import * as service from "./service";
import { auditContextOf } from "../lib/auditLog";

// A4
export async function list(_req: Request, res: Response) {
  const result = await service.listSpvs();
  res.status(200).json(result);
}

// A5
export async function create(req: Request, res: Response) {
  const result = await service.createSpv(req.body, auditContextOf(req));
  res.status(201).json(result);
}

// A6
export async function update(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  const result = await service.updateSpv(id, req.body, auditContextOf(req));
  res.status(200).json(result);
}
