import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import type { SiteUpdateStatus } from "../../src/generated/prisma/client";
import { storeSample } from "../helpers/uploads";
import { createCategory, createPublishedPackageWithAllocations } from "./catalog";

// Fixtures for the category projects tests (categories/): a category on a published package, uploads through the category presign, and
// projects and updates written straight to their tables for the read-side tests.

/** A category and a published package allocating all of it to that category. */
export async function categoryOnPackage(name = "Mining") {
  const category = await createCategory({ name });
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id, name: `${name} package` });
  return { categoryId: category.id, packageId: pkg.package.id };
}

type Kind = "cover_image" | "project_image" | "project_video" | "update_image";

/** Uploads a real file through the category presign route and returns the object key a save may carry. */
export async function uploadedCategoryFile(categoryId: string, h: { Authorization: string }, kind: Kind, fileName = kind === "project_video" ? "clip.mp4" : "photo.png"): Promise<string> {
  const mimeType = kind === "project_video" ? "video/mp4" : "image/png";
  const presign = await request(app).post(`/admin/categories/${categoryId}/presign`).set(h).send({ kind, fileName, mimeType, sizeBytes: 1024 });
  if (presign.status !== 200) throw new Error(`presign failed: ${presign.status} ${JSON.stringify(presign.body)}`);
  // A video is checked by size and type only; an image's first bytes must be a real PNG.
  if (kind === "project_video") await putObject(presign.body.objectKey, Buffer.alloc(256, 0x20), "video/mp4");
  else await storeSample(presign.body.objectKey, "image/png");
  return presign.body.objectKey as string;
}

/** A project written straight to the table. */
export async function insertProject(categoryId: string, createdBy: string, over: Partial<{ name: string; visible: boolean; displayOrder: number }> = {}) {
  const now = new Date();
  return prisma.site.create({
    data: { categoryId, name: over.name ?? "North pit", city: "Kalgoorlie", country: "AU", visible: over.visible ?? true, displayOrder: over.displayOrder ?? 0, createdBy, createdAt: now, updatedAt: now },
  });
}

/** A project update written straight to the table (no notice, no checks), in any status. */
export async function insertProjectUpdate(projectId: string, createdBy: string, status: SiteUpdateStatus, title: string, publishedAt = new Date()) {
  const at = status === "draft" ? null : publishedAt;
  return prisma.siteUpdate.create({
    data: {
      siteId: projectId,
      title,
      bodyHtml: `<p>${title} body</p>`,
      status,
      publishedAt: at,
      retractedAt: status === "retracted" ? publishedAt : null,
      retractedBy: status === "retracted" ? createdBy : null,
      createdBy,
      createdAt: publishedAt,
      updatedAt: publishedAt,
    },
  });
}
