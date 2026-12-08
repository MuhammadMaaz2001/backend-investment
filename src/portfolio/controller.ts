import { Request, Response } from "express";
import * as service from "./service";
import { getActivity } from "./activity";
import { getTransactions } from "./transactions";
import { getDocumentDownload, listDocuments, type DocumentKind } from "./documents";

export async function portfolio(req: Request, res: Response) {
  res.status(200).json(await service.getPortfolio(req.user!.sub));
}

export async function spread(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await service.getSpread(req.user!.sub, id));
}

export async function activity(req: Request, res: Response) {
  res.status(200).json(await getActivity(req.user!.sub, req.validated!.query as { limit: number; before?: string }));
}

export async function transactions(req: Request, res: Response) {
  res.status(200).json(await getTransactions(req.user!.sub, req.validated!.query as { limit: number; before?: string }));
}

export async function documents(req: Request, res: Response) {
  res.status(200).json(await listDocuments(req.user!.sub));
}

export async function documentDownload(req: Request, res: Response) {
  const { kind, id } = req.validated!.params as { kind: DocumentKind; id: string };
  // A link to a personal document: never let a shared cache keep a copy.
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).json(await getDocumentDownload(req.user!.sub, kind, id));
}
