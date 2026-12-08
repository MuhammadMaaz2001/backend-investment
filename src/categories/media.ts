import { randomUUID } from "crypto";
import { BadRequestError } from "../errors/AppError";
import { deleteObject, getPresignedGetUrl, getPresignedPutUrl } from "../lib/s3";
import { logger } from "../lib/logger";
import { assertKeyUnder, safeKeyFileName, verifyUploadedObject } from "../uploads/verify";
import { CATEGORY_MEDIA_RULES, S3_PRESIGN_EXPIRY_SECONDS, type CategoryMediaKind } from "../config/constants";
import type { CategoryPresignInput } from "./schema";

/**
 * Stored files of a category's profile, projects and project updates: one folder per category and kind (categories/<id>/<kind>/), the
 * package media rules (config/constants.ts's CATEGORY_MEDIA_RULES), the same checks as package update images.
 */

export const mediaFolder = (categoryId: string, kind: CategoryMediaKind) => `categories/${categoryId}/${kind}/`;

/** A presigned PUT for one file, its key minted in the category's folder for that kind from a safe form of the file's name. */
export async function presignCategoryUpload(categoryId: string, input: CategoryPresignInput) {
  const rules = CATEGORY_MEDIA_RULES[input.kind];
  if (input.sizeBytes > rules.maxBytes) throw new BadRequestError("File exceeds maximum allowed size for this kind");
  if (!rules.allowedMimeTypes.includes(input.mimeType)) throw new BadRequestError("Unsupported file type for this kind");
  const objectKey = `${mediaFolder(categoryId, input.kind)}${randomUUID()}-${safeKeyFileName(input.fileName)}`;
  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);
  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

/**
 * The files a record is about to carry: each key in this category's folder for its kind, none twice, none attached to another record
 * (`attachedElsewhere`, checked BEFORE a file is read back, because a refused file is deleted and a file another record uses must never
 * be), and each new one a real file of an allowed type and size.
 */
export async function checkMediaKeys(
  categoryId: string,
  files: { objectKey: string; kind: CategoryMediaKind }[],
  attached: { objectKey: string; ownedHere: boolean }[],
) {
  const keys = files.map((f) => f.objectKey);
  if (new Set(keys).size !== keys.length) throw new BadRequestError("The same file was added twice");
  for (const f of files) assertKeyUnder(f.objectKey, mediaFolder(categoryId, f.kind));
  if (attached.some((a) => !a.ownedHere)) throw new BadRequestError("A file is already used elsewhere");
  const own = new Set(attached.map((a) => a.objectKey));
  for (const f of files) if (!own.has(f.objectKey)) await verifyUploadedObject(f.objectKey, CATEGORY_MEDIA_RULES[f.kind]);
}

/** Deletes files no record uses any more, after the change committed; a failure is only logged (the file is orphaned, never wrongly kept). */
export async function discardObjects(keys: string[]) {
  for (const key of keys) {
    try {
      await deleteObject(key);
    } catch (err) {
      logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[categories] could not delete a file that is no longer used");
    }
  }
}

export const signed = (key: string) => getPresignedGetUrl(key, S3_PRESIGN_EXPIRY_SECONDS);
