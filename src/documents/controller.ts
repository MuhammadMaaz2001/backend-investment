import { Request, Response } from "express";
import * as service from "./service";

// B5
export async function presign(req: Request, res: Response) {
  const result = await service.presignUpload(req.user!.sub, req.body);
  res.status(200).json(result);
}

// B6
export async function register(req: Request, res: Response) {
  const result = await service.registerDocument(req.user!.sub, req.body, req.ip);
  res.status(201).json(result);
}

// B7
export async function download(req: Request, res: Response) {
  const result = await service.getDownloadUrl(req.user!.sub, req.params.id as string);
  res.status(200).json(result);
}

// B10
export async function remove(req: Request, res: Response) {
  const result = await service.deleteDocument(req.user!.sub, req.params.id as string, req.ip);
  res.status(200).json(result);
}
