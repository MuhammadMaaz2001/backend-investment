import { Request, Response } from "express";
import * as earlyExit from "./earlyExit";
import type { ListEarlyExitsQuery } from "./adminSchema";

const idOf = (req: Request) => (req.validated!.params as { id: string }).id;
const actorOf = (req: Request) => ({ adminId: req.user!.sub, roles: req.user!.roles, ip: req.ip });

export async function list(req: Request, res: Response) {
  res.status(200).json(await earlyExit.listEarlyExits(req.validated!.query as ListEarlyExitsQuery));
}

export async function get(req: Request, res: Response) {
  res.status(200).json(await earlyExit.getEarlyExit(idOf(req)));
}

export async function decide(req: Request, res: Response) {
  res.status(200).json(await earlyExit.decideEarlyExit(actorOf(req), idOf(req), req.body));
}

export async function raiseSettlement(req: Request, res: Response) {
  res.status(201).json(await earlyExit.raiseEarlyExitSettlement(actorOf(req), idOf(req), req.body));
}
