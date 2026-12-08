import type { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import * as service from "./service";
import type { DeletionKind } from "./types";

/** The id of the record the route names (`:id`, or `:investorId` on the investors router). */
const idOf = (req: Request) => {
  const params = req.validated!.params as { id?: string; investorId?: string };
  return (params.id ?? params.investorId)!;
};

/** GET …/:id/deletion — what deleting it would do, or why it cannot be deleted. */
export function previewFor(kind: DeletionKind) {
  return async (req: Request, res: Response) => {
    res.status(200).json(await service.previewDeletion(kind, idOf(req)));
  };
}

/** DELETE …/:id — deletes it permanently; returns what was deleted. */
export function deleteFor(kind: DeletionKind) {
  return async (req: Request, res: Response) => {
    res.status(200).json(await service.deleteRecord(kind, idOf(req), { ...auditContextOf(req), roles: req.user?.roles ?? [] }));
  };
}
