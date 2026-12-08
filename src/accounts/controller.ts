import { Request, Response } from "express";
import * as service from "./service";

export async function create(req: Request, res: Response) {
  res.status(201).json(await service.createAccount(req.user!.sub, req.body, req.ip));
}
