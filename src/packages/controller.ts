import { Request, Response } from "express";
import * as service from "./service";
import { ListPackagesQueryInput } from "./schema";
import type { ChangeActor } from "./bankDetails";

// Who is making the request, for the audit entry and the email a bank details change produces.
function actorFrom(req: Request): ChangeActor {
  return { id: req.user!.sub, ip: req.ip, userAgent: req.get("user-agent") ?? null };
}

function packageIdParam(req: Request): string {
  return (req.validated!.params as { id: string }).id;
}

// B1
export async function list(req: Request, res: Response) {
  const input = req.validated!.query as ListPackagesQueryInput;
  const result = await service.listPackages(input);
  res.status(200).json(result);
}

// The package picker (optionsRoutes.ts)
export async function listOptions(_req: Request, res: Response) {
  res.status(200).json(await service.listPackageOptions());
}

// B2
export async function getOne(req: Request, res: Response) {
  const result = await service.getPackage(packageIdParam(req));
  res.status(200).json(result);
}

// B3
export async function create(req: Request, res: Response) {
  const result = await service.createPackage(req.body, actorFrom(req));
  res.status(201).json(result);
}

// B4
export async function update(req: Request, res: Response) {
  const result = await service.updatePackage(packageIdParam(req), req.body, actorFrom(req));
  res.status(200).json(result);
}

// B5
export async function setAllocations(req: Request, res: Response) {
  const result = await service.setAllocations(packageIdParam(req), req.body, actorFrom(req));
  res.status(200).json(result);
}

// B6
export async function upsertContent(req: Request, res: Response) {
  const result = await service.upsertContent(packageIdParam(req), req.body, actorFrom(req));
  res.status(200).json(result);
}

// B7
export async function presign(req: Request, res: Response) {
  const result = await service.presignPackageUpload(packageIdParam(req), req.body);
  res.status(200).json(result);
}

// B8
export async function publish(req: Request, res: Response) {
  const result = await service.publishPackage(packageIdParam(req), req.body, actorFrom(req));
  res.status(200).json(result);
}

// B9
export async function archive(req: Request, res: Response) {
  const result = await service.archivePackage(packageIdParam(req), actorFrom(req));
  res.status(200).json(result);
}
