import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { NotFoundError } from "../errors/AppError";
import { sanitizeRichHtml } from "../lib/sanitizeRichHtml";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { CategoryPresignInput, CreateCategoryInput, UpdateCategoryInput } from "./schema";
import { checkMediaKeys, discardObjects, presignCategoryUpload, signed } from "./media";

// A1
export async function listCategories() {
  const categories = await prisma.category.findMany({
    include: { spv: { select: { name: true, jurisdiction: true } } },
    orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
  });
  return { categories };
}

// A2
export async function createCategory(input: CreateCategoryInput, ctx?: AuditContext) {
  // spvId must reference a real SPV row — same "verify the referenced id actually exists"
  // discipline as Slice 1 (director/UBO/company ownerId checks in documents/service.ts).
  const spv = await prisma.spv.findUnique({ where: { id: input.spvId } });
  if (!spv) throw new NotFoundError("SPV");

  const category = await prisma.$transaction(async (tx) => {
    const created = await tx.category.create({
      data: {
        spvId: input.spvId,
        name: input.name,
        payoutCadence: input.payoutCadence,
        displayOrder: input.displayOrder,
      },
    });
    if (ctx) await auditLog(tx, { actor: ctx.actorId, action: "category_created", entity: "category", entityId: created.id, details: { spvId: input.spvId, payoutCadence: input.payoutCadence }, ip: ctx.ip });
    return created;
  });
  return { category };
}

// A description sanitised once on the way in; an empty editor (or script-only markup) stores no description at all.
function cleanDescription(html: string | null): string | null {
  if (html === null) return null;
  const clean = sanitizeRichHtml(html);
  return isRichTextEffectivelyEmpty(clean) ? null : clean;
}

// A3 — also the category's profile (description and cover), which every signed-in investor reads on package pages.
export async function updateCategory(id: string, input: UpdateCategoryInput, ctx?: AuditContext) {
  const existing = await prisma.category.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("Category");
  const descriptionHtml = input.descriptionHtml === undefined ? undefined : cleanDescription(input.descriptionHtml);
  // A move names an SPV that exists, as at creation.
  if (input.spvId !== undefined && input.spvId !== existing.spvId && !(await prisma.spv.findUnique({ where: { id: input.spvId }, select: { id: true } }))) throw new NotFoundError("SPV");
  const newCover = input.coverImageKey && input.coverImageKey !== existing.coverImageKey ? input.coverImageKey : null;
  if (newCover) {
    // A cover belongs to its category only: no other category's profile may already carry the same file.
    const elsewhere = await prisma.category.count({ where: { coverImageKey: newCover, id: { not: id } } });
    await checkMediaKeys(id, [{ objectKey: newCover, kind: "cover_image" }], elsewhere ? [{ objectKey: newCover, ownedHere: false }] : []);
  }

  const category = await prisma.$transaction(async (tx) => {
    const updated = await tx.category.update({
      where: { id },
      data: {
        spvId: input.spvId,
        name: input.name,
        payoutCadence: input.payoutCadence,
        active: input.active,
        displayOrder: input.displayOrder,
        descriptionHtml,
        coverImageKey: input.coverImageKey,
      },
    });
    if (ctx) await auditLog(tx, { actor: ctx.actorId, action: "category_updated", entity: "category", entityId: id, details: { fields: Object.keys(input), activeFrom: existing.active, activeTo: updated.active, ...(updated.spvId !== existing.spvId ? { spvFrom: existing.spvId, spvTo: updated.spvId } : {}) }, ip: ctx.ip });
    return updated;
  });
  if (input.coverImageKey !== undefined && existing.coverImageKey && existing.coverImageKey !== input.coverImageKey) await discardObjects([existing.coverImageKey]);
  return { category };
}

// GET /admin/categories/:id — the category with its profile, a fresh cover link and how many projects it has.
export async function getCategory(id: string) {
  const category = await prisma.category.findUnique({ where: { id } });
  if (!category) throw new NotFoundError("Category");
  const projectCount = await prisma.site.count({ where: { categoryId: id } });
  return { category: { ...category, coverImageViewUrl: category.coverImageKey ? await signed(category.coverImageKey) : null, projectCount } };
}

// POST /admin/categories/:id/presign — an upload for the cover, a project's photo or video, or a project update's image.
export async function presignUpload(id: string, input: CategoryPresignInput) {
  if (!(await prisma.category.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundError("Category");
  return presignCategoryUpload(id, input);
}
