import { Request, Response } from "express";
import { auditContextOf } from "../lib/auditLog";
import { PACKAGE_PREVIEW_HEADER } from "../config/constants";
import * as updates from "./updates";
import * as versions from "./versions";
import * as notes from "./notes";
import * as preview from "./preview";
import type {
  CreatePackageNoteInput,
  CreatePackageUpdateInput,
  EditPackageUpdateInput,
  ListAdminUpdatesQuery,
  ListNotesQuery,
  ListPublishedUpdatesQuery,
  ListVersionsQuery,
} from "./dataRoomSchema";

const params = (req: Request) => req.validated!.params as { id: string; updateId?: string; versionNumber?: number };
const query = <T>(req: Request) => req.validated!.query as T;

// --- Admin: updates ---
export async function listUpdates(req: Request, res: Response) {
  res.status(200).json(await updates.listAdminUpdates(params(req).id, query<ListAdminUpdatesQuery>(req)));
}
export async function createUpdate(req: Request, res: Response) {
  res.status(201).json(await updates.createUpdate(params(req).id, req.body as CreatePackageUpdateInput, auditContextOf(req)));
}
export async function editUpdate(req: Request, res: Response) {
  const p = params(req);
  res.status(200).json(await updates.editUpdate(p.id, p.updateId!, req.body as EditPackageUpdateInput, auditContextOf(req)));
}
export async function publishUpdate(req: Request, res: Response) {
  const p = params(req);
  res.status(200).json(await updates.publishUpdate(p.id, p.updateId!, auditContextOf(req)));
}
export async function deleteUpdate(req: Request, res: Response) {
  const p = params(req);
  res.status(200).json(await updates.deleteUpdate(p.id, p.updateId!, auditContextOf(req)));
}

// --- Admin: versions ---
export async function listVersions(req: Request, res: Response) {
  res.status(200).json(await versions.listVersions(params(req).id, query<ListVersionsQuery>(req)));
}
export async function getVersion(req: Request, res: Response) {
  const p = params(req);
  res.status(200).json(await versions.getVersion(p.id, p.versionNumber!));
}

// --- Admin: internal notes ---
export async function listNotes(req: Request, res: Response) {
  res.status(200).json(await notes.listNotes(params(req).id, query<ListNotesQuery>(req)));
}
export async function addNote(req: Request, res: Response) {
  res.status(201).json(await notes.addNote(params(req).id, req.body as CreatePackageNoteInput, auditContextOf(req)));
}

// --- Admin: preview link ---
export async function issuePreviewLink(req: Request, res: Response) {
  res.status(201).json(await preview.issuePreviewLink(params(req).id, auditContextOf(req)));
}

// --- Investor: updates feed, and the preview a link opens ---
export async function listPublishedUpdates(req: Request, res: Response) {
  res.status(200).json(await updates.listUpdatesForInvestor(params(req).id, req.user!.sub, query<ListPublishedUpdatesQuery>(req)));
}
export async function getPreview(req: Request, res: Response) {
  res.status(200).json(await preview.getPreview(params(req).id, req.get(PACKAGE_PREVIEW_HEADER)));
}
