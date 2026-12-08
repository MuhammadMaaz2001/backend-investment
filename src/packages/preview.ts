import { createHash, randomBytes } from "crypto";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { ConflictError, NotFoundError } from "../errors/AppError";
import { PACKAGE_PREVIEW_TTL_MINUTES } from "../config/constants";
import { getPackageDetailForPreview } from "./service";
import { publishedUpdatesPage } from "./updates";

/**
 * Previewing a package that is not live (a draft or an archived one) as an investor would see it, through a short-lived link.
 *
 * An admin asks for a link (audited). It is a random token, shown once, of which only the SHA-256 is stored. It is for ONE package, read-only,
 * and grants nothing else: the only route that accepts it is GET /packages/:id/preview, and it arrives in a header, never a URL. It stops working
 * when it expires, or as soon as the package is published (packages/versions.ts revokes every open link in the publishing transaction).
 * Anything wrong with a token (unknown, another package's, expired, revoked) gets the same 404 as an unknown package.
 */

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function issuePreviewLink(packageId: string, actor: AuditContext) {
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, select: { status: true } });
  if (!pkg) throw new NotFoundError("Package");
  if (pkg.status === "published") throw new ConflictError("This package is already published; open it as an investor would");

  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PACKAGE_PREVIEW_TTL_MINUTES * 60 * 1000);
  await prisma.$transaction(async (tx) => {
    const link = await tx.packagePreviewLink.create({ data: { packageId, tokenHash: hashToken(token), createdBy: actor.actorId, createdAt: now, expiresAt } });
    await auditLog(tx, { actor: actor.actorId, action: "package_preview_link_issued", entity: "package", entityId: packageId, details: { linkId: link.id }, ip: actor.ip });
  });
  return { token, expiresAt };
}

export async function getPreview(packageId: string, token: string | undefined) {
  if (!token) throw new NotFoundError("Package");
  const link = await prisma.packagePreviewLink.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!link || link.packageId !== packageId || link.revokedAt !== null || link.expiresAt.getTime() <= Date.now()) throw new NotFoundError("Package");

  const detail = await getPackageDetailForPreview(packageId);
  return { ...detail, updates: await publishedUpdatesPage(packageId, { page: 1, pageSize: 10 }), previewExpiresAt: link.expiresAt };
}
