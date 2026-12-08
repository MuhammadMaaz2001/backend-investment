import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { signed } from "./media";
import { PROJECT_ORDER } from "./projects";
import { publishedUpdatesPage } from "./projectUpdates";
import { heldCategoryIds, userHoldsCategory } from "./holding";
import type { LatestProjectUpdatesQuery, ListProjectUpdatesQuery } from "./projectSchema";

/**
 * What an investor reads about where their money works. A category's profile: any signed-in investor, for a category a published package
 * allocates to (or one they hold). Its projects and their published updates: only an investor who holds the category (categories/holding.ts),
 * only visible projects. Anything else - another category, a hidden project, a draft or retracted update, an unknown id - is the same 404.
 * Built field by field: no admin, author, visibility flag or storage key ever leaves here.
 */

const dateOnly = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** A visible project in a category the user holds, or a 404. */
async function visibleHeldProject(userId: string, projectId: string) {
  const project = await prisma.site.findFirst({
    where: { id: projectId, visible: true },
    include: { category: { select: { id: true, name: true } }, media: { orderBy: [{ displayOrder: "asc" }, { id: "asc" }] } },
  });
  if (!project || !(await userHoldsCategory(userId, project.categoryId))) throw new NotFoundError("Project");
  return project;
}

const shapeMedia = async (m: { id: string; type: "image" | "video"; objectKey: string; fileName: string | null; caption: string | null; displayOrder: number }) => ({
  id: m.id,
  type: m.type,
  fileName: m.fileName,
  caption: m.caption,
  displayOrder: m.displayOrder,
  viewUrl: await signed(m.objectKey),
});

// GET /categories/:id
export async function getCategory(userId: string, categoryId: string) {
  const category = await prisma.category.findUnique({ where: { id: categoryId }, select: { id: true, name: true, descriptionHtml: true, coverImageKey: true } });
  if (!category) throw new NotFoundError("Category");
  const holdsCategory = await userHoldsCategory(userId, categoryId);
  const onAPublishedPackage = await prisma.packageAllocation.count({ where: { categoryId, package: { status: "published" } } });
  if (!holdsCategory && onAPublishedPackage === 0) throw new NotFoundError("Category");
  return {
    category: {
      id: category.id,
      name: category.name,
      descriptionHtml: category.descriptionHtml,
      coverImageViewUrl: category.coverImageKey ? await signed(category.coverImageKey) : null,
      holdsCategory,
    },
  };
}

// GET /categories/:id/projects
export async function listProjects(userId: string, categoryId: string) {
  const category = await prisma.category.findUnique({ where: { id: categoryId }, select: { id: true, name: true } });
  if (!category || !(await userHoldsCategory(userId, categoryId))) throw new NotFoundError("Category");
  const rows = await prisma.site.findMany({
    where: { categoryId, visible: true },
    include: { media: { orderBy: [{ displayOrder: "asc" }, { id: "asc" }] } },
    orderBy: [...PROJECT_ORDER],
  });
  const latest = rows.length
    ? await prisma.siteUpdate.groupBy({ by: ["siteId"], where: { siteId: { in: rows.map((r) => r.id) }, status: "published" }, _max: { publishedAt: true } })
    : [];
  const latestBy = new Map(latest.map((l) => [l.siteId, l._max.publishedAt]));
  const items = await Promise.all(
    rows.map(async (r) => {
      // The card's picture: the project's first media item by display order, photo or video alike.
      const cover = r.media[0] ?? null;
      return {
        id: r.id,
        name: r.name,
        city: r.city,
        country: r.country,
        status: r.status,
        startDate: dateOnly(r.startDate),
        coverMedia: cover ? { type: cover.type, viewUrl: await signed(cover.objectKey) } : null,
        latestUpdateAt: latestBy.get(r.id) ?? null,
      };
    }),
  );
  return { category, items };
}

// GET /projects/:id
export async function getProject(userId: string, projectId: string) {
  const p = await visibleHeldProject(userId, projectId);
  const stats = await prisma.siteUpdate.aggregate({ where: { siteId: projectId, status: "published" }, _count: { _all: true }, _max: { publishedAt: true } });
  return {
    project: {
      id: p.id,
      name: p.name,
      descriptionHtml: p.descriptionHtml,
      city: p.city,
      country: p.country,
      status: p.status,
      startDate: dateOnly(p.startDate),
      category: p.category,
      media: await Promise.all(p.media.map(shapeMedia)),
      updateCount: stats._count._all,
      latestUpdateAt: stats._max.publishedAt,
    },
  };
}

// GET /projects/:id/updates
export async function listProjectUpdates(userId: string, projectId: string, query: ListProjectUpdatesQuery) {
  const p = await visibleHeldProject(userId, projectId);
  return { project: { id: p.id, name: p.name }, ...(await publishedUpdatesPage(projectId, query)) };
}

// GET /projects/updates/latest — the newest published updates across every visible project of every category the user holds.
export async function latestUpdates(userId: string, query: LatestProjectUpdatesQuery) {
  const categoryIds = await heldCategoryIds(userId);
  if (categoryIds.length === 0) return { items: [] };
  const rows = await prisma.siteUpdate.findMany({
    where: { status: "published", site: { visible: true, categoryId: { in: categoryIds } } },
    include: {
      site: { select: { id: true, name: true, category: { select: { name: true } } } },
      images: { orderBy: [{ displayOrder: "asc" }, { id: "asc" }], take: 1 },
    },
    orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
    take: query.limit,
  });
  const items = await Promise.all(
    rows.map(async (r) => ({
      updateId: r.id,
      projectId: r.site.id,
      projectName: r.site.name,
      categoryName: r.site.category.name,
      title: r.title,
      publishedAt: r.publishedAt!,
      firstImageViewUrl: r.images[0] ? await signed(r.images[0].objectKey) : null,
    })),
  );
  return { items };
}
