import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { NotFoundError } from "../errors/AppError";
import type { CreatePackageNoteInput, ListNotesQuery } from "./dataRoomSchema";

/**
 * Admin-only internal notes on a package: plain text, append-only (the database refuses an edit or delete). They are read and written by
 * admin and super admin alone, appear in no investor response and no snapshot, and the audit entry names the note by id, never by its text.
 */

async function assertPackageExists(packageId: string) {
  if (!(await prisma.package.findUnique({ where: { id: packageId }, select: { id: true } }))) throw new NotFoundError("Package");
}

export async function listNotes(packageId: string, query: ListNotesQuery) {
  await assertPackageExists(packageId);
  const [rows, total] = await Promise.all([
    prisma.packageInternalNote.findMany({ where: { packageId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.packageInternalNote.count({ where: { packageId } }),
  ]);
  const actors = await resolveActors(prisma, rows.map((r) => r.authorId));
  return { items: rows.map((r) => ({ id: r.id, body: r.body, author: actorOf(r.authorId, actors)!, createdAt: r.createdAt })), total, page: query.page, pageSize: query.pageSize };
}

export async function addNote(packageId: string, input: CreatePackageNoteInput, actor: AuditContext) {
  await assertPackageExists(packageId);
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.packageInternalNote.create({ data: { packageId, authorId: actor.actorId, body: input.body, createdAt: new Date() } });
    await auditLog(tx, { actor: actor.actorId, action: "package_note_added", entity: "package", entityId: packageId, details: { noteId: created.id }, ip: actor.ip });
    return created;
  });
  const actors = await resolveActors(prisma, [row.authorId]);
  return { note: { id: row.id, body: row.body, author: actorOf(row.authorId, actors)!, createdAt: row.createdAt } };
}
