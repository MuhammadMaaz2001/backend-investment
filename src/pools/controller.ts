import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./service";
import * as settings from "./settings";
import type { ListPoolsQuery } from "./schema";

const idOf = (req: Request) => (req.validated!.params as { id: string }).id;
const rolesOf = (req: Request) => req.user!.roles;

export async function list(req: Request, res: Response) {
  res.status(200).json(await service.listPools(req.validated!.query as ListPoolsQuery));
}
export async function get(req: Request, res: Response) {
  res.status(200).json(await service.getPool(idOf(req), rolesOf(req)));
}
export async function create(req: Request, res: Response) {
  res.status(201).json(await service.createPool(auditContextOf(req), rolesOf(req), req.body));
}
export async function addMember(req: Request, res: Response) {
  res.status(200).json(await service.addMember(auditContextOf(req), rolesOf(req), idOf(req), req.body));
}
export async function removeMember(req: Request, res: Response) {
  const { id, investmentId } = req.validated!.params as { id: string; investmentId: string };
  res.status(200).json(await service.removeMember(auditContextOf(req), rolesOf(req), id, investmentId, req.body));
}
export async function replaceMember(req: Request, res: Response) {
  res.status(200).json(await service.replaceMember(auditContextOf(req), rolesOf(req), idOf(req), req.body));
}
export async function dissolve(req: Request, res: Response) {
  res.status(200).json(await service.dissolvePool(auditContextOf(req), rolesOf(req), idOf(req), req.body));
}
export async function reopen(req: Request, res: Response) {
  res.status(200).json(await service.reopenPool(auditContextOf(req), rolesOf(req), idOf(req)));
}

export async function getSettings(_req: Request, res: Response) {
  res.status(200).json(await settings.settingsForAdmin());
}
export async function putSettings(req: Request, res: Response) {
  res.status(200).json(await settings.savePoolingSettings(auditContextOf(req), rolesOf(req), req.body));
}
export async function putDisclaimer(req: Request, res: Response) {
  res.status(200).json(await settings.saveDisclaimer(auditContextOf(req), rolesOf(req), req.body));
}
