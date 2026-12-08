import { Request, Response } from "express";
import * as service from "./service";

// C1
export async function list(_req: Request, res: Response) {
  const result = await service.listPublishedPackages();
  res.status(200).json(result);
}

// C2
export async function getOne(req: Request, res: Response) {
  const id = (req.validated!.params as { id: string }).id;
  const result = await service.getPublishedPackage(id);
  res.status(200).json(result);
}
