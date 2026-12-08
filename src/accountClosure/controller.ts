import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./service";

export async function get(req: Request, res: Response) {
  res.status(200).json(await service.getOwnRequest(req.user!.sub));
}

export async function request(req: Request, res: Response) {
  const { created, request: view } = await service.requestClosure(auditContextOf(req), req.body);
  // 201 for a new request; 200 when one was already waiting (nothing new was made).
  res.status(created ? 201 : 200).json({ request: view });
}

export async function cancel(req: Request, res: Response) {
  res.status(200).json(await service.cancelOwnRequest(auditContextOf(req)));
}
