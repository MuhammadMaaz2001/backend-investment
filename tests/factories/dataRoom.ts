import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import type { InvestmentStatus } from "../../src/generated/prisma/client";
import { authHeaderFor } from "../helpers/auth";
import { storeSample } from "../helpers/uploads";
import { createAdmin, createApprovedInvestor } from "./users";
import { createTestInvestment } from "./investments";
import { createPublishedPackageWithAllocations } from "./catalog";

// Fixtures for the package data room tests (FAQs, updates, versions, preview links, notes).

/** An admin (or other admin role) and the headers that sign requests as them. */
export async function dataRoomAdmin(roles: string[] = ["admin"]) {
  const { user } = await createAdmin({ roles });
  return { user, h: authHeaderFor(user.id, { roles }) };
}

/** A published package, as the real admin flow leaves one; returns its id. */
export async function publishedPackageId(options: Parameters<typeof createPublishedPackageWithAllocations>[0] = {}): Promise<string> {
  return (await createPublishedPackageWithAllocations(options)).package.id;
}

/** An investor holding `packageId` through an investment in `status` (default active), on an account in `userStatus` (default active). */
export async function holder(packageId: string, status: InvestmentStatus = "active", userStatus: "active" | "inactive" | "suspended" | "closed" = "active") {
  const { user, investorProfile } = await createApprovedInvestor({ status: userStatus });
  const investment = await createTestInvestment({ investorId: investorProfile.id, packageId, status });
  return { user, investorProfile, investment, h: authHeaderFor(user.id) };
}

/** An investor with no investment at all. */
export async function plainInvestor() {
  const { user, investorProfile } = await createApprovedInvestor();
  return { user, investorProfile, h: authHeaderFor(user.id) };
}

/** Uploads a real PNG through the presign route and returns the object key a post may carry. */
export async function uploadedUpdateImage(packageId: string, h: { Authorization: string }, fileName = "photo.png"): Promise<string> {
  const presign = await request(app).post(`/admin/packages/${packageId}/presign`).set(h).send({ kind: "update_image", fileName, mimeType: "image/png", sizeBytes: 1024 });
  if (presign.status !== 200) throw new Error(`presign failed: ${presign.status} ${JSON.stringify(presign.body)}`);
  await storeSample(presign.body.objectKey, "image/png");
  return presign.body.objectKey as string;
}

/** A published update written straight to the table (no notice, no checks), for the feed's ordering tests. */
export async function insertPublishedUpdate(packageId: string, createdBy: string, publishedAt: Date, title = "An update") {
  return prisma.packageUpdate.create({
    data: { packageId, title, bodyHtml: `<p>${title}</p>`, status: "published", publishedAt, createdBy, createdAt: publishedAt, updatedAt: publishedAt },
  });
}
