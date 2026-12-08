import { Request, Response } from "express";
import * as service from "./service";
import * as projects from "./projects";
import * as projectUpdates from "./projectUpdates";
import { auditContextOf } from "../lib/auditLog";
import type { CategoryPresignInput } from "./schema";
import type { CreateProjectInput, CreateProjectUpdateInput, EditProjectInput, EditProjectUpdateInput, ListAdminProjectUpdatesQuery } from "./projectSchema";

// A1
export async function list(_req: Request, res: Response) {
  const result = await service.listCategories();
  res.status(200).json(result);
}

// A2
export async function create(req: Request, res: Response) {
  const result = await service.createCategory(req.body, auditContextOf(req));
  res.status(201).json(result);
}

// A3
export async function update(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  const result = await service.updateCategory(id, req.body, auditContextOf(req));
  res.status(200).json(result);
}

// --- Profile and uploads ---
export async function getOne(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await service.getCategory(id));
}
export async function presign(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await service.presignUpload(id, req.body as CategoryPresignInput));
}

// --- Projects ---
const projectParams = (req: Request) => req.validated!.params as { id: string; projectId: string; updateId?: string };

export async function listProjects(req: Request, res: Response) {
  res.status(200).json(await projects.listProjects(projectParams(req).id));
}
export async function createProject(req: Request, res: Response) {
  res.status(201).json(await projects.createProject(projectParams(req).id, req.body as CreateProjectInput, auditContextOf(req)));
}
export async function getProject(req: Request, res: Response) {
  const p = projectParams(req);
  res.status(200).json(await projects.getProject(p.id, p.projectId));
}
export async function editProject(req: Request, res: Response) {
  const p = projectParams(req);
  res.status(200).json(await projects.editProject(p.id, p.projectId, req.body as EditProjectInput, auditContextOf(req)));
}

// --- Project updates ---
export async function listProjectUpdates(req: Request, res: Response) {
  const p = projectParams(req);
  res.status(200).json(await projectUpdates.listAdminUpdates(p.id, p.projectId, req.validated!.query as ListAdminProjectUpdatesQuery));
}
export async function createProjectUpdate(req: Request, res: Response) {
  const p = projectParams(req);
  res.status(201).json(await projectUpdates.createUpdate(p.id, p.projectId, req.body as CreateProjectUpdateInput, auditContextOf(req)));
}
export async function editProjectUpdate(req: Request, res: Response) {
  const p = projectParams(req);
  res.status(200).json(await projectUpdates.editUpdate(p.id, p.projectId, p.updateId!, req.body as EditProjectUpdateInput, auditContextOf(req)));
}
export async function publishProjectUpdate(req: Request, res: Response) {
  const p = projectParams(req);
  res.status(200).json(await projectUpdates.publishUpdate(p.id, p.projectId, p.updateId!, auditContextOf(req)));
}
export async function retractProjectUpdate(req: Request, res: Response) {
  const p = projectParams(req);
  res.status(200).json(await projectUpdates.retractUpdate(p.id, p.projectId, p.updateId!, auditContextOf(req)));
}
export async function deleteProjectUpdate(req: Request, res: Response) {
  const p = projectParams(req);
  res.status(200).json(await projectUpdates.deleteUpdate(p.id, p.projectId, p.updateId!, auditContextOf(req)));
}
