import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { NotFoundError } from "../errors/AppError";
import { sanitizeRichHtml } from "../lib/sanitizeRichHtml";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { checkMediaKeys, discardObjects, signed } from "./media";
import type { CreateProjectInput, EditProjectInput, ProjectMediaInput } from "./projectSchema";

/**
 * A category's projects (the `sites` table), admin side: create, edit (media sent whole), show or hide. A project is never deleted: an admin
 * hides it (`visible: false`), and its holders then see neither it nor its updates. Investors read projects through categories/investor.ts.
 */

type Db = Prisma.TransactionClient | typeof prisma;

const MEDIA_ORDER = [{ displayOrder: "asc" }, { id: "asc" }] as const;
const WITH_MEDIA = { media: { orderBy: [...MEDIA_ORDER] } } satisfies Prisma.SiteInclude;
type ProjectRow = Prisma.SiteGetPayload<{ include: typeof WITH_MEDIA }>;

export const PROJECT_ORDER = [{ displayOrder: "asc" }, { name: "asc" }, { id: "asc" }] as const;

async function assertCategoryExists(categoryId: string) {
  if (!(await prisma.category.findUnique({ where: { id: categoryId }, select: { id: true } }))) throw new NotFoundError("Category");
}

/** The project, within its own category only: another category's project id is a 404 like an unknown one. */
export async function findProject(db: Db, categoryId: string, projectId: string): Promise<ProjectRow> {
  const row = await db.site.findFirst({ where: { id: projectId, categoryId }, include: WITH_MEDIA });
  if (!row) throw new NotFoundError("Project");
  return row;
}

// Sanitised once on the way in; script-only markup becomes an empty description.
function cleanDescription(html: string | undefined): string | undefined {
  if (html === undefined) return undefined;
  const clean = sanitizeRichHtml(html);
  return isRichTextEffectivelyEmpty(clean) ? "" : clean;
}

const kindOf = (m: ProjectMediaInput) => (m.type === "video" ? ("project_video" as const) : ("project_image" as const));

/** The project's new media set: keys in this category's folders, none used by another project, each new file read back and checked. */
async function checkMedia(categoryId: string, projectId: string | null, media: ProjectMediaInput[]) {
  const keys = media.map((m) => m.objectKey);
  const attached = keys.length ? await prisma.siteMedia.findMany({ where: { objectKey: { in: keys } }, select: { objectKey: true, siteId: true } }) : [];
  await checkMediaKeys(
    categoryId,
    media.map((m) => ({ objectKey: m.objectKey, kind: kindOf(m) })),
    attached.map((a) => ({ objectKey: a.objectKey, ownedHere: a.siteId === projectId })),
  );
}

const mediaData = (media: ProjectMediaInput[]) =>
  media.map((m, index) => ({ type: m.type, objectKey: m.objectKey, fileName: m.fileName ?? null, caption: m.caption ?? null, displayOrder: m.displayOrder ?? index }));

const dateOnly = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const toDate = (s: string | null | undefined) => (s === undefined ? undefined : s === null ? null : new Date(`${s}T00:00:00.000Z`));

async function shapeAdmin(row: ProjectRow, actors: Awaited<ReturnType<typeof resolveActors>>, publishedUpdateCount: number) {
  return {
    id: row.id,
    categoryId: row.categoryId,
    name: row.name,
    descriptionHtml: row.descriptionHtml,
    city: row.city,
    country: row.country,
    status: row.status,
    startDate: dateOnly(row.startDate),
    displayOrder: row.displayOrder,
    visible: row.visible,
    createdBy: actorOf(row.createdBy, actors)!,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    media: await Promise.all(
      row.media.map(async (m) => ({ id: m.id, type: m.type, objectKey: m.objectKey, fileName: m.fileName, caption: m.caption, displayOrder: m.displayOrder, viewUrl: await signed(m.objectKey) })),
    ),
    publishedUpdateCount,
  };
}

async function publishedCounts(projectIds: string[]): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map();
  const rows = await prisma.siteUpdate.groupBy({ by: ["siteId"], where: { siteId: { in: projectIds }, status: "published" }, _count: { _all: true } });
  return new Map(rows.map((r) => [r.siteId, r._count._all]));
}

async function shapeOne(row: ProjectRow) {
  const counts = await publishedCounts([row.id]);
  return { project: await shapeAdmin(row, await resolveActors(prisma, [row.createdBy]), counts.get(row.id) ?? 0) };
}

export async function listProjects(categoryId: string) {
  await assertCategoryExists(categoryId);
  const rows = await prisma.site.findMany({ where: { categoryId }, include: WITH_MEDIA, orderBy: [...PROJECT_ORDER] });
  const [actors, counts] = await Promise.all([resolveActors(prisma, rows.map((r) => r.createdBy)), publishedCounts(rows.map((r) => r.id))]);
  return { items: await Promise.all(rows.map((r) => shapeAdmin(r, actors, counts.get(r.id) ?? 0))) };
}

export async function getProject(categoryId: string, projectId: string) {
  return shapeOne(await findProject(prisma, categoryId, projectId));
}

export async function createProject(categoryId: string, input: CreateProjectInput, actor: AuditContext) {
  await assertCategoryExists(categoryId);
  const media = input.media ?? [];
  await checkMedia(categoryId, null, media);

  const now = new Date();
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.site.create({
      data: {
        categoryId,
        name: input.name,
        descriptionHtml: cleanDescription(input.descriptionHtml) ?? "",
        city: input.city,
        country: input.country,
        status: input.status,
        startDate: toDate(input.startDate),
        displayOrder: input.displayOrder,
        visible: input.visible,
        createdBy: actor.actorId,
        createdAt: now,
        updatedAt: now,
        media: { create: mediaData(media) },
      },
      include: WITH_MEDIA,
    });
    await auditLog(tx, { actor: actor.actorId, action: "category_project_created", entity: "category", entityId: categoryId, details: { projectId: created.id, visible: created.visible }, ip: actor.ip });
    return created;
  });
  return shapeOne(row);
}

export async function editProject(categoryId: string, projectId: string, input: EditProjectInput, actor: AuditContext) {
  const existing = await findProject(prisma, categoryId, projectId);
  if (input.media) await checkMedia(categoryId, projectId, input.media);

  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sites WHERE id = ${projectId}::uuid FOR UPDATE`;
    if (input.media) {
      await tx.siteMedia.deleteMany({ where: { siteId: projectId } });
      await tx.siteMedia.createMany({ data: mediaData(input.media).map((m) => ({ ...m, siteId: projectId })) });
    }
    await tx.site.update({
      where: { id: projectId },
      data: {
        name: input.name,
        descriptionHtml: cleanDescription(input.descriptionHtml),
        city: input.city,
        country: input.country,
        status: input.status,
        startDate: toDate(input.startDate),
        displayOrder: input.displayOrder,
        visible: input.visible,
        updatedAt: new Date(),
      },
    });
    await auditLog(tx, {
      actor: actor.actorId,
      action: "category_project_edited",
      entity: "category",
      entityId: categoryId,
      details: { projectId, fields: Object.keys(input), ...(input.visible !== undefined ? { visibleFrom: existing.visible, visibleTo: input.visible } : {}) },
      ip: actor.ip,
    });
    return findProject(tx, categoryId, projectId);
  });

  if (input.media) {
    const kept = new Set(input.media.map((m) => m.objectKey));
    await discardObjects(existing.media.map((m) => m.objectKey).filter((key) => !kept.has(key)));
  }
  return shapeOne(row);
}
