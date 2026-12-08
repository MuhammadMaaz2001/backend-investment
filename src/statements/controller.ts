import { Request, Response } from "express";
import * as service from "./service";

export async function create(req: Request, res: Response) {
  res.status(201).json(await service.generateAccountStatement(req.user!.sub, req.body));
}

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listStatements(req.user!.sub));
}

export async function download(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).json(await service.getStatementDownload(req.user!.sub, id));
}
