import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { auditLog, AuditContext } from "../lib/auditLog";
import { resolveActors, actorOf } from "../lib/actors";
import { sanitizeRichHtml } from "../lib/sanitizeRichHtml";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { deleteObject, getPresignedGetUrl, getPresignedPutUrl } from "../lib/s3";
import { assertKeyUnder, safeKeyFileName, verifyUploadedObject } from "../uploads/verify";
import { BadRequestError } from "../errors/AppError";
import {
  DASHBOARD_OVERVIEW_IMAGE_MAX_BYTES,
  DASHBOARD_OVERVIEW_IMAGE_MIME_TYPES,
  DASHBOARD_OVERVIEW_KEY_PREFIX,
  S3_PRESIGN_EXPIRY_SECONDS,
} from "../config/constants";
import { logger } from "../lib/logger";
import type { OverviewPresignInput, SaveOverviewInput } from "./overviewSchema";

/**
 * The investor dashboard's "what the company does" panel. ONE shared block: an admin or the super admin writes it, every investor
 * reads it. The text is sanitised when saved (lib/sanitizeRichHtml.ts); the image is checked when saved (uploads/verify.ts: the
 * stored object is read back - size, real type, magic bytes - and a refused one is deleted), stored by object key and re-signed
 * on every read, never as a URL.
 */

const IMAGE_RULES = { allowedMimeTypes: DASHBOARD_OVERVIEW_IMAGE_MIME_TYPES, maxBytes: DASHBOARD_OVERVIEW_IMAGE_MAX_BYTES };

async function imageUrlOf(key: string | null): Promise<string | null> {
  return key ? getPresignedGetUrl(key, S3_PRESIGN_EXPIRY_SECONDS) : null;
}

/** What an investor sees: null until the panel has been written. */
export async function getOverviewForInvestor() {
  const row = await prisma.dashboardOverview.findUnique({ where: { id: true } });
  if (!row) return { overview: null };
  return { overview: { title: row.title, bodyHtml: row.bodyHtml, imageUrl: await imageUrlOf(row.imageKey), updatedAt: row.updatedAt.toISOString() } };
}

export async function getOverviewForAdmin() {
  const row = await prisma.dashboardOverview.findUnique({ where: { id: true } });
  if (!row) return { overview: null };
  const actors = await resolveActors(prisma, [row.updatedBy]);
  return {
    overview: {
      title: row.title,
      bodyHtml: row.bodyHtml,
      imageKey: row.imageKey,
      imageUrl: await imageUrlOf(row.imageKey),
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: actorOf(row.updatedBy, actors),
    },
  };
}

/** A URL to upload the panel's image to. Nothing is stored until the panel is saved with the returned key. */
export async function presignOverviewImage(actor: AuditContext, input: OverviewPresignInput) {
  if (!DASHBOARD_OVERVIEW_IMAGE_MIME_TYPES.includes(input.mimeType)) throw new BadRequestError("Use a JPEG, PNG or WebP image");
  const safeName = safeKeyFileName(input.fileName);
  const objectKey = `${DASHBOARD_OVERVIEW_KEY_PREFIX}${randomUUID()}-${safeName}`;
  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);
  await auditLog(prisma, { actor: actor.actorId, action: "dashboard_overview_image_presigned", entity: "dashboard_overview", details: { mimeType: input.mimeType, sizeBytes: input.sizeBytes }, ip: actor.ip });
  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

/** Writes the panel. `imageKey`: left out = keep the current image, null = remove it, a key = use that (just uploaded) one. */
export async function saveOverview(actor: AuditContext, input: SaveOverviewInput) {
  const bodyHtml = sanitizeRichHtml(input.bodyHtml);
  // Sanitising can remove everything that looked like text (a script block, say): the panel must still say something.
  if (isRichTextEffectivelyEmpty(bodyHtml)) throw new BadRequestError("Write some text for the panel");

  const existing = await prisma.dashboardOverview.findUnique({ where: { id: true } });
  let imageKey = existing?.imageKey ?? null;
  if (input.imageKey !== undefined) {
    if (input.imageKey === null) {
      imageKey = null;
    } else if (input.imageKey !== existing?.imageKey) {
      assertKeyUnder(input.imageKey, DASHBOARD_OVERVIEW_KEY_PREFIX);
      await verifyUploadedObject(input.imageKey, IMAGE_RULES);
      imageKey = input.imageKey;
    }
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.dashboardOverview.upsert({
      where: { id: true },
      create: { id: true, title: input.title, bodyHtml, imageKey, updatedBy: actor.actorId, updatedAt: now },
      update: { title: input.title, bodyHtml, imageKey, updatedBy: actor.actorId, updatedAt: now },
    });
    await auditLog(tx, {
      actor: actor.actorId,
      action: "dashboard_overview_updated",
      entity: "dashboard_overview",
      details: { created: !existing, titleChanged: existing?.title !== input.title, bodyChanged: existing?.bodyHtml !== bodyHtml, imageChanged: (existing?.imageKey ?? null) !== imageKey },
      ip: actor.ip,
    });
  });

  // The replaced image is no longer reachable from anywhere; remove it. A failure leaves an orphan file, not a broken panel.
  if (existing?.imageKey && existing.imageKey !== imageKey) {
    deleteObject(existing.imageKey).catch((err: unknown) => logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[dashboard] could not delete a replaced overview image"));
  }
  return getOverviewForAdmin();
}
