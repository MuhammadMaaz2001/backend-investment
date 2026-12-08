import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { BadRequestError, ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { sanitizeRichHtml } from "../lib/sanitizeRichHtml";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { deleteObject, getPresignedGetUrl } from "../lib/s3";
import { logger } from "../lib/logger";
import { assertKeyUnder, verifyUploadedObject } from "../uploads/verify";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { PACKAGE_HOLDING_STATUSES, PACKAGE_MEDIA_ALLOWED_MIME_TYPES, PACKAGE_MEDIA_MAX_SIZE_BYTES, S3_PRESIGN_EXPIRY_SECONDS } from "../config/constants";
import type { CreatePackageUpdateInput, EditPackageUpdateInput, ListAdminUpdatesQuery, ListPublishedUpdatesQuery } from "./dataRoomSchema";

/**
 * A package's operational updates feed. An admin drafts a post (text and up to six images), publishes it, and may edit it afterwards; a draft can
 * be deleted, a published post never can (the database refuses too). Investors see published posts only, newest first.
 *
 * Publishing is one transaction: a conditional draft-to-published update (so it happens once however many people press the button), the audit
 * entry, and the in-app notice to every holder of the package, written in batches. Editing a published post never tells anyone again.
 */

type Db = Prisma.TransactionClient | typeof prisma;

const IMAGE_RULES = { allowedMimeTypes: PACKAGE_MEDIA_ALLOWED_MIME_TYPES.update_image, maxBytes: PACKAGE_MEDIA_MAX_SIZE_BYTES.update_image };
const imageFolder = (packageId: string) => `packages/${packageId}/update_image/`;
const IMAGE_ORDER = [{ displayOrder: "asc" }, { id: "asc" }] as const;
const WITH_IMAGES = { images: { orderBy: [...IMAGE_ORDER] } } satisfies Prisma.PackageUpdateInclude;

type UpdateRow = Prisma.PackageUpdateGetPayload<{ include: typeof WITH_IMAGES }>;

async function assertPackageExists(packageId: string) {
  if (!(await prisma.package.findUnique({ where: { id: packageId }, select: { id: true } }))) throw new NotFoundError("Package");
}

async function findUpdate(db: Db, packageId: string, updateId: string) {
  const row = await db.packageUpdate.findFirst({ where: { id: updateId, packageId }, include: WITH_IMAGES });
  if (!row) throw new NotFoundError("Update");
  return row;
}

// The update's text, sanitised once on the way in. The request schema checked the raw text; sanitising can empty it (script-only markup), which is refused too.
function cleanBody(html: string): string {
  const clean = sanitizeRichHtml(html);
  if (isRichTextEffectivelyEmpty(clean)) throw new ValidationError({ formErrors: [], fieldErrors: { bodyHtml: ["The update cannot be empty"] } });
  return clean;
}

type ImageInput = NonNullable<CreatePackageUpdateInput["images"]>;
const imageData = (images: ImageInput) =>
  images.map((image, index) => ({ objectKey: image.objectKey, fileName: image.fileName ?? null, altText: image.altText ?? null, displayOrder: image.displayOrder ?? index }));

/**
 * The images a post is about to carry. Each key must be one this package's presign minted (a folder of its own), used once only across every post
 * (checked BEFORE the stored file is read, because a refused file is deleted and a file already attached must never be), and, if it is new to this
 * post, a real image of an allowed type and size.
 */
async function checkImages(packageId: string, updateId: string | null, images: ImageInput) {
  const keys = images.map((i) => i.objectKey);
  if (new Set(keys).size !== keys.length) throw new BadRequestError("The same image was added twice");
  for (const key of keys) assertKeyUnder(key, imageFolder(packageId));
  if (keys.length === 0) return;
  const attached = await prisma.packageUpdateImage.findMany({ where: { objectKey: { in: keys } }, select: { objectKey: true, updateId: true } });
  if (attached.some((a) => a.updateId !== updateId)) throw new BadRequestError("An image is already used by another update");
  const own = new Set(attached.map((a) => a.objectKey));
  for (const key of keys) if (!own.has(key)) await verifyUploadedObject(key, IMAGE_RULES);
}

async function discardObjects(keys: string[]) {
  for (const key of keys) {
    try {
      await deleteObject(key);
    } catch (err) {
      logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[packages] could not delete an update image that is no longer used");
    }
  }
}

const signed = (key: string) => getPresignedGetUrl(key, S3_PRESIGN_EXPIRY_SECONDS);

async function shapeAdmin(row: UpdateRow, actors: Awaited<ReturnType<typeof resolveActors>>) {
  return {
    id: row.id,
    packageId: row.packageId,
    title: row.title,
    bodyHtml: row.bodyHtml,
    status: row.status,
    publishedAt: row.publishedAt,
    createdBy: actorOf(row.createdBy, actors)!,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    images: await Promise.all(
      row.images.map(async (i) => ({ id: i.id, objectKey: i.objectKey, fileName: i.fileName, altText: i.altText, displayOrder: i.displayOrder, viewUrl: await signed(i.objectKey) })),
    ),
  };
}

// ---------- Admin ----------

export async function listAdminUpdates(packageId: string, query: ListAdminUpdatesQuery) {
  await assertPackageExists(packageId);
  const where: Prisma.PackageUpdateWhereInput = { packageId, ...(query.status ? { status: query.status } : {}) };
  const [rows, total] = await Promise.all([
    prisma.packageUpdate.findMany({ where, include: WITH_IMAGES, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.packageUpdate.count({ where }),
  ]);
  const actors = await resolveActors(prisma, rows.map((r) => r.createdBy));
  return { items: await Promise.all(rows.map((r) => shapeAdmin(r, actors))), total, page: query.page, pageSize: query.pageSize };
}

export async function createUpdate(packageId: string, input: CreatePackageUpdateInput, actor: AuditContext) {
  await assertPackageExists(packageId);
  const images = input.images ?? [];
  const bodyHtml = cleanBody(input.bodyHtml);
  await checkImages(packageId, null, images);

  const now = new Date();
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.packageUpdate.create({
      data: { packageId, title: input.title, bodyHtml, createdBy: actor.actorId, createdAt: now, updatedAt: now, images: { create: imageData(images) } },
      include: WITH_IMAGES,
    });
    await auditLog(tx, { actor: actor.actorId, action: "package_update_created", entity: "package", entityId: packageId, details: { updateId: created.id }, ip: actor.ip });
    return created;
  });
  return { update: await shapeAdmin(row, await resolveActors(prisma, [row.createdBy])) };
}

export async function editUpdate(packageId: string, updateId: string, input: EditPackageUpdateInput, actor: AuditContext) {
  const existing = await findUpdate(prisma, packageId, updateId);
  const bodyHtml = input.bodyHtml === undefined ? undefined : cleanBody(input.bodyHtml);
  if (input.images) await checkImages(packageId, updateId, input.images);

  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM package_updates WHERE id = ${updateId}::uuid FOR UPDATE`;
    if (input.images) {
      await tx.packageUpdateImage.deleteMany({ where: { updateId } });
      await tx.packageUpdateImage.createMany({ data: imageData(input.images).map((i) => ({ ...i, updateId })) });
    }
    await tx.packageUpdate.update({ where: { id: updateId }, data: { title: input.title, bodyHtml, updatedAt: new Date() } });
    await auditLog(tx, {
      actor: actor.actorId,
      action: "package_update_edited",
      entity: "package",
      entityId: packageId,
      details: { updateId, fields: Object.keys(input), wasPublished: existing.status === "published" },
      ip: actor.ip,
    });
    return findUpdate(tx, packageId, updateId);
  });

  if (input.images) {
    const kept = new Set(input.images.map((i) => i.objectKey));
    await discardObjects(existing.images.map((i) => i.objectKey).filter((key) => !kept.has(key)));
  }
  return { update: await shapeAdmin(row, await resolveActors(prisma, [row.createdBy])) };
}

/** Every user who holds the package: an investment signed through matured (not a draft, cancelled, withdrawn or reversed one), on an active account. */
export async function packageHolderUserIds(db: Db, packageId: string): Promise<string[]> {
  const holders = await db.investment.findMany({
    where: { packageId, status: { in: [...PACKAGE_HOLDING_STATUSES] }, investor: { user: { status: "active" } } },
    select: { investor: { select: { userId: true } } },
    distinct: ["investorId"],
  });
  return holders.map((h) => h.investor.userId);
}

export async function publishUpdate(packageId: string, updateId: string, actor: AuditContext) {
  const { row, notificationIds } = await prisma.$transaction(async (tx) => {
    const now = new Date();
    // Conditional on still being a draft: two people publishing at once, or a repeat, change nothing the second time and tell no one twice.
    const flipped = await tx.packageUpdate.updateMany({ where: { id: updateId, packageId, status: "draft" }, data: { status: "published", publishedAt: now, updatedAt: now } });
    if (flipped.count === 0) {
      const exists = await tx.packageUpdate.findFirst({ where: { id: updateId, packageId }, select: { id: true } });
      throw exists ? new ConflictError("This update is already published") : new NotFoundError("Update");
    }
    await auditLog(tx, { actor: actor.actorId, action: "package_update_published", entity: "package", entityId: packageId, details: { updateId }, ip: actor.ip });
    // The notice carries the package id and nothing else: its words are fixed (notifications/rules.ts).
    const told = await notifyMany(tx, { type: "package.update_published", userIds: await packageHolderUserIds(tx, packageId), payload: { packageId } });
    return { row: await findUpdate(tx, packageId, updateId), notificationIds: told.notificationIds };
  });
  await enqueueDispatch(notificationIds);
  return { update: await shapeAdmin(row, await resolveActors(prisma, [row.createdBy])) };
}

export async function deleteUpdate(packageId: string, updateId: string, actor: AuditContext) {
  const existing = await findUpdate(prisma, packageId, updateId);
  if (existing.status !== "draft") throw new ConflictError("A published update cannot be deleted");
  await prisma.$transaction(async (tx) => {
    const gone = await tx.packageUpdate.deleteMany({ where: { id: updateId, packageId, status: "draft" } });
    if (gone.count === 0) throw new ConflictError("A published update cannot be deleted");
    await auditLog(tx, { actor: actor.actorId, action: "package_update_deleted", entity: "package", entityId: packageId, details: { updateId }, ip: actor.ip });
  });
  await discardObjects(existing.images.map((i) => i.objectKey));
  return { deleted: true as const };
}

// ---------- Investor ----------

/** The published posts of a package, newest first (by when each was published, then id), with fresh signed image links. */
export async function publishedUpdatesPage(packageId: string, query: ListPublishedUpdatesQuery) {
  const where: Prisma.PackageUpdateWhereInput = { packageId, status: "published" };
  const [rows, total] = await Promise.all([
    prisma.packageUpdate.findMany({ where, include: WITH_IMAGES, orderBy: [{ publishedAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.packageUpdate.count({ where }),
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

/** How many updates are published and when the newest was: what the package detail shows beside the content. */
export async function publishedUpdateStats(packageId: string) {
  const stats = await prisma.packageUpdate.aggregate({ where: { packageId, status: "published" }, _count: { _all: true }, _max: { publishedAt: true } });
  return { updateCount: stats._count._all, latestUpdateAt: stats._max.publishedAt };
}

/** Whether this user holds the package (an investment signed through matured), by their own account. */
async function userHoldsPackage(userId: string, packageId: string): Promise<boolean> {
  const held = await prisma.investment.count({ where: { packageId, status: { in: [...PACKAGE_HOLDING_STATUSES] }, investor: { userId } } });
  return held > 0;
}

/**
 * GET /packages/:id/updates. Any signed-in investor reads a published package's updates. An archived package's updates are for the people who hold
 * it; everyone else, and every draft, gets the same 404 as an unknown id.
 */
export async function listUpdatesForInvestor(packageId: string, userId: string, query: ListPublishedUpdatesQuery) {
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, select: { id: true, name: true, status: true } });
  const visible = pkg?.status === "published" || (pkg?.status === "archived" && (await userHoldsPackage(userId, packageId)));
  if (!pkg || !visible) throw new NotFoundError("Package");
  // The package's name comes with the page: a holder of an archived package cannot read GET /packages/:id (404), and the updates page still needs a title.
  return { package: { id: pkg.id, name: pkg.name }, ...(await publishedUpdatesPage(packageId, query)) };
}
