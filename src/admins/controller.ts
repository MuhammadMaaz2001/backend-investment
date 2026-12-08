import { Request, Response } from "express";
import * as service from "./service";

const idParam = (req: Request) => (req.validated!.params as { id: string }).id;

export async function list(_req: Request, res: Response) {
  res.status(200).json({ admins: await service.listAdmins() });
}

export async function invite(req: Request, res: Response) {
  res.status(201).json({ admin: await service.inviteAdmin(req.user!.sub, req.body, req.ip) });
}

export async function reinvite(req: Request, res: Response) {
  res.status(200).json({ admin: await service.reinviteAdmin(req.user!.sub, idParam(req), req.ip) });
}

export async function changeRoles(req: Request, res: Response) {
  res.status(200).json({ admin: await service.changeAdminRoles(req.user!.sub, idParam(req), req.body, req.ip) });
}

export async function deactivate(req: Request, res: Response) {
  res.status(200).json({ admin: await service.deactivateAdmin(req.user!.sub, idParam(req), req.ip) });
}

export async function reactivate(req: Request, res: Response) {
  res.status(200).json({ admin: await service.reactivateAdmin(req.user!.sub, idParam(req), req.ip) });
}

export async function resetMfa(req: Request, res: Response) {
  res.status(200).json({ admin: await service.resetAdminMfa(req.user!.sub, idParam(req), req.ip) });
}
