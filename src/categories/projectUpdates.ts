import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { sanitizeRichHtml } from "../lib/sanitizeRichHtml";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { checkMediaKeys, discardObjects, signed } from "./media";
import { findProject } from "./projects";
import { categoryHolderUserIds } from "./holding";
import type { CreateProjectUpdateInput, EditProjectUpdateInput, ListAdminProjectUpdatesQuery, ListProjectUpdatesQuery } from "./projectSchema";

/**
 * A project's updates feed, admin side, and the published page investors read. As a package's updates (packages/updates.ts): an admin drafts
 * a post (text and up to six images), publishes it once (a conditional draft-to-published update, the audit entry and the bell notice to the
 * category's holders in one transaction), and may edit it afterwards without telling anyone again; a draft can be deleted. Unlike a package
 * update, a published post can be RETRACTED: kept, frozen, hidden from investors (the database refuses any later change or delete).
 * Publishing on a hidden project is refused: its holders could not open what the notice points at.
 */

type Db = Prisma.TransactionClient | typeof prisma;

const IMAGE_ORDER = [{ displayOrder: "asc" }, { id: "asc" }] as const;
const WITH_IMAGES = { images: { orderBy: [...IMAGE_ORDER] } } satisfies Prisma.SiteUpdateInclude;
type UpdateRow = Prisma.SiteUpdateGetPayload<{ include: typeof WITH_IMAGES }>;

async function findUpdate(db: Db, projectId: string, updateId: string) {
  const row = await db.siteUpdate.findFirst({ where: { id: updateId, siteId: projectId }, include: WITH_IMAGES });
  if (!row) throw new NotFoundError("Update");
  return row;
}

// Sanitised once on the way in. The request schema checked the raw text; sanitising can empty it (script-only markup), which is refused too.
function cleanBody(html: string): string {
  const clean = sanitizeRichHtml(html);
  if (isRichTextEffectivelyEmpty(clean)) throw new ValidationError({ formErrors: [], fieldErrors: { bodyHtml: ["The update cannot be empty"] } });
  return clean;
}

type ImageInput = NonNullable<CreateProjectUpdateInput["images"]>;
const imageData = (images: ImageInput) =>
  images.map((image, index) => ({ objectKey: image.objectKey, fileName: image.fileName ?? null, altText: image.altText ?? null, displayOrder: image.displayOrder ?? index }));

async function checkImages(categoryId: string, updateId: string | null, images: ImageInput) {
  const keys = images.map((i) => i.objectKey);
  const attached = keys.length ? await prisma.siteUpdateImage.findMany({ where: { objectKey: { in: keys } }, select: { objectKey: true, updateId: true } }) : [];
  await checkMediaKeys(
    categoryId,
    images.map((i) => ({ objectKey: i.objectKey, kind: "update_image" as const })),
    attached.map((a) => ({ objectKey: a.objectKey, ownedHere: a.updateId === updateId })),
  );
}

async function shapeAdmin(row: UpdateRow, actors: Awaited<ReturnType<typeof resolveActors>>) {
  return {
    id: row.id,
    projectId: row.siteId,
    title: row.title,
    bodyHtml: row.bodyHtml,
    status: row.status,
    publishedAt: row.publishedAt,
    retractedAt: row.retractedAt,
    retractedBy: actorOf(row.retractedBy, actors),
    createdBy: actorOf(row.createdBy, actors)!,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    images: await Promise.all(
      row.images.map(async (i) => ({ id: i.id, objectKey: i.objectKey, fileName: i.fileName, altText: i.altText, displayOrder: i.displayOrder, viewUrl: await signed(i.objectKey) })),
    ),
  };
}

const shapeOne = async (row: UpdateRow) => ({ update: await shapeAdmin(row, await resolveActors(prisma, [row.createdBy, row.retractedBy])) });

// ---------- Admin ----------

export async function listAdminUpdates(categoryId: string, projectId: string, query: ListAdminProjectUpdatesQuery) {
  await findProject(prisma, categoryId, projectId);
  const where: Prisma.SiteUpdateWhereInput = { siteId: projectId, ...(query.status ? { status: query.status } : {}) };
  const [rows, total] = await Promise.all([
    prisma.siteUpdate.findMany({ where, include: WITH_IMAGES, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.siteUpdate.count({ where }),
  ]);
  const actors = await resolveActors(prisma, rows.flatMap((r) => [r.createdBy, r.retractedBy]));
  return { items: await Promise.all(rows.map((r) => shapeAdmin(r, actors))), total, page: query.page, pageSize: query.pageSize };
}

export async function createUpdate(categoryId: string, projectId: string, input: CreateProjectUpdateInput, actor: AuditContext) {
  await findProject(prisma, categoryId, projectId);
  const images = input.images ?? [];
  const bodyHtml = cleanBody(input.bodyHtml);
  await checkImages(categoryId, null, images);

  const now = new Date();
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.siteUpdate.create({
      data: { siteId: projectId, title: input.title, bodyHtml, createdBy: actor.actorId, createdAt: now, updatedAt: now, images: { create: imageData(images) } },
      include: WITH_IMAGES,
    });
    await auditLog(tx, { actor: actor.actorId, action: "category_project_update_created", entity: "category", entityId: categoryId, details: { projectId, updateId: created.id }, ip: actor.ip });
    return created;
  });
  return shapeOne(row);
}

export async function editUpdate(categoryId: string, projectId: string, updateId: string, input: EditProjectUpdateInput, actor: AuditContext) {
  await findProject(prisma, categoryId, projectId);
  const existing = await findUpdate(prisma, projectId, updateId);
  if (existing.status === "retracted") throw new ConflictError("A retracted update cannot be edited");
  const bodyHtml = input.bodyHtml === undefined ? undefined : cleanBody(input.bodyHtml);
  if (input.images) await checkImages(categoryId, updateId, input.images);

  const row = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ status: string }[]>`SELECT status::text AS status FROM site_updates WHERE id = ${updateId}::uuid FOR UPDATE`;
    if (locked[0]?.status === "retracted") throw new ConflictError("A retracted update cannot be edited");
    if (input.images) {
      await tx.siteUpdateImage.deleteMany({ where: { updateId } });
      await tx.siteUpdateImage.createMany({ data: imageData(input.images).map((i) => ({ ...i, updateId })) });
    }
    await tx.siteUpdate.update({ where: { id: updateId }, data: { title: input.title, bodyHtml, updatedAt: new Date() } });
    await auditLog(tx, {
      actor: actor.actorId,
      action: "category_project_update_edited",
      entity: "category",
      entityId: categoryId,
      details: { projectId, updateId, fields: Object.keys(input), wasPublished: existing.status === "published" },
      ip: actor.ip,
    });
    return findUpdate(tx, projectId, updateId);
  });

  if (input.images) {
    const kept = new Set(input.images.map((i) => i.objectKey));
    await discardObjects(existing.images.map((i) => i.objectKey).filter((key) => !kept.has(key)));
  }
  return shapeOne(row);
}

export async function publishUpdate(categoryId: string, projectId: string, updateId: string, actor: AuditContext) {
  await findProject(prisma, categoryId, projectId);
  const { row, notificationIds } = await prisma.$transaction(async (tx) => {
    // Held for the transaction, so the project cannot be hidden between this check and the notice.
    const project = await tx.$queryRaw<{ visible: boolean }[]>`SELECT visible FROM sites WHERE id = ${projectId}::uuid FOR SHARE`;
    if (!project[0]?.visible) throw new ConflictError("Make the project visible before publishing an update");
    const now = new Date();
    // Conditional on still being a draft: two people publishing at once, or a repeat, change nothing the second time and tell no one twice.
    const flipped = await tx.siteUpdate.updateMany({ where: { id: updateId, siteId: projectId, status: "draft" }, data: { status: "published", publishedAt: now, updatedAt: now } });
    if (flipped.count === 0) {
      const existing = await findUpdate(tx, projectId, updateId);
      throw new ConflictError(existing.status === "retracted" ? "A retracted update cannot be published again" : "This update is already published");
    }
    await auditLog(tx, { actor: actor.actorId, action: "category_project_update_published", entity: "category", entityId: categoryId, details: { projectId, updateId }, ip: actor.ip });
    // The notice links to the project (its words are fixed, notifications/rules.ts) and names the update only so a retraction can take it back. The bell only, never an email.
    const told = await notifyMany(tx, { type: "category.project_update_published", userIds: await categoryHolderUserIds(tx, categoryId), payload: { projectId, updateId } });
    return { row: await findUpdate(tx, projectId, updateId), notificationIds: told.notificationIds };
  });
  await enqueueDispatch(notificationIds);
  return shapeOne(row);
}

/** Takes a published post back: kept (and frozen) for the record, hidden from every investor. Tells no one; its bell notices are withdrawn (kept, never shown or counted). */
export async function retractUpdate(categoryId: string, projectId: string, updateId: string, actor: AuditContext) {
  await findProject(prisma, categoryId, projectId);
  const row = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const flipped = await tx.siteUpdate.updateMany({
      where: { id: updateId, siteId: projectId, status: "published" },
      data: { status: "retracted", retractedAt: now, retractedBy: actor.actorId, updatedAt: now },
    });
    if (flipped.count === 0) {
      const existing = await findUpdate(tx, projectId, updateId);
      throw new ConflictError(existing.status === "draft" ? "A draft cannot be retracted; delete it instead" : "This update is already retracted");
    }
    const withdrawn = await tx.notification.updateMany({
      where: { type: "category.project_update_published", channel: "in_app", withdrawnAt: null, payload: { path: ["updateId"], equals: updateId } },
      data: { withdrawnAt: now, updatedAt: now },
    });
    await auditLog(tx, { actor: actor.actorId, action: "category_project_update_retracted", entity: "category", entityId: categoryId, details: { projectId, updateId, noticesWithdrawn: withdrawn.count }, ip: actor.ip });
    return findUpdate(tx, projectId, updateId);
  });
  return shapeOne(row);
}

export async function deleteUpdate(categoryId: string, projectId: string, updateId: string, actor: AuditContext) {
  await findProject(prisma, categoryId, projectId);
  const existing = await findUpdate(prisma, projectId, updateId);
  if (existing.status !== "draft") throw new ConflictError("A published or retracted update cannot be deleted");
  await prisma.$transaction(async (tx) => {
    const gone = await tx.siteUpdate.deleteMany({ where: { id: updateId, siteId: projectId, status: "draft" } });
    if (gone.count === 0) throw new ConflictError("A published or retracted update cannot be deleted");
    await auditLog(tx, { actor: actor.actorId, action: "category_project_update_deleted", entity: "category", entityId: categoryId, details: { projectId, updateId }, ip: actor.ip });
  });
  await discardObjects(existing.images.map((i) => i.objectKey));
  return { deleted: true as const };
}

// ---------- Investor ----------

/** A project's published posts, newest first (by when each was published, then id), with fresh signed image links. Callers check visibility. */
export async function publishedUpdatesPage(projectId: string, query: ListProjectUpdatesQuery) {
  const where: Prisma.SiteUpdateWhereInput = { siteId: projectId, status: "published" };
  const [rows, total] = await Promise.all([
    prisma.siteUpdate.findMany({ where, include: WITH_IMAGES, orderBy: [{ publishedAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.siteUpdate.count({ where }),
  ]);
  const items = await Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      title: r.title,
      bodyHtml: r.bodyHtml,
      publishedAt: r.publishedAt!,
      images: await Promise.all(r.images.map(async (i) => ({ id: i.id, fileName: i.fileName, altText: i.altText, displayOrder: i.displayOrder, viewUrl: await signed(i.objectKey) }))),
    })),
  );
  return { items, total, page: query.page, pageSize: query.pageSize };
}
