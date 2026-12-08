import { Request, Response } from "express";
import * as investor from "./investor";
import type { LatestProjectUpdatesQuery, ListProjectUpdatesQuery } from "./projectSchema";

// Investor reads (categories/investor.ts), always as the signed-in user.
const id = (req: Request) => (req.validated!.params as { id: string }).id;

export async function getCategory(req: Request, res: Response) {
  res.status(200).json(await investor.getCategory(req.user!.sub, id(req)));
}
export async function listCategoryProjects(req: Request, res: Response) {
  res.status(200).json(await investor.listProjects(req.user!.sub, id(req)));
}
export async function latestProjectUpdates(req: Request, res: Response) {
  res.status(200).json(await investor.latestUpdates(req.user!.sub, req.validated!.query as LatestProjectUpdatesQuery));
}
export async function getProject(req: Request, res: Response) {
  res.status(200).json(await investor.getProject(req.user!.sub, id(req)));
}
export async function listProjectUpdates(req: Request, res: Response) {
  res.status(200).json(await investor.listProjectUpdates(req.user!.sub, id(req), req.validated!.query as ListProjectUpdatesQuery));
}
