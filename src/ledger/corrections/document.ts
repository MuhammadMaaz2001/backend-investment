import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma";
import { auditLog } from "../../lib/auditLog";
import { getPresignedGetUrl, getPresignedPutUrl } from "../../lib/s3";
import { assertKeyUnder, safeKeyFileName, verifyUploadedObject } from "../../uploads/verify";
import { KYC_ALLOWED_MIME_TYPES, LEDGER_CORRECTION_DOCUMENT_LINK_SECONDS, LEDGER_CORRECTION_DOCUMENT_MAX_BYTES, S3_PRESIGN_EXPIRY_SECONDS } from "../../config/constants";
import { BadRequestError, NotFoundError } from "../../errors/AppError";
import type { CorrectionDocumentInput, CorrectionDocumentPresignInput } from "./schema";

/**
 * The document that supports a manual ledger correction (a signed instruction, a bank or auditor's note): required, uploaded by the administrator who
 * raises the correction, and held to the same checks as every other upload (the agent change-of-agent consent document is the pattern): minted into
 * the caller's OWN folder, a key that is safe and not already attached to another correction, then the stored object is read back (exists, within
 * the limit, a PDF, JPEG or PNG that its first bytes agree with, the scan hook; a refused file is deleted). What is kept is what was found, never what
 * the client claimed. It is set when the correction is raised and never changes (a trigger), is private (opened through a link that lasts a minute,
 * every open audited) and no response names its key.
 */

/** The folder an administrator's correction uploads are minted in: their own, so a key can be checked as belonging to the caller. */
export const correctionFolderFor = (adminId: string) => `ledger-correction-documents/${adminId}/`;

/** A name to show for a file: no path, no control characters. The object key is built separately and never from this. */
function displayName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\/]/g, "_").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 255) : "file";
}

export interface VerifiedCorrectionDocument {
  key: string;
  name: string;
  contentType: string;
  sizeBytes: number;
}

/** A presigned upload into the administrator's own folder. Nothing is stored in the database until the correction is raised. */
export async function presignCorrectionDocument(adminId: string, input: CorrectionDocumentPresignInput) {
  const safeName = safeKeyFileName(input.fileName);
  const objectKey = `${correctionFolderFor(adminId)}${randomUUID()}-${safeName}`;
  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);
  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

export const correctionFileAlreadyUsed = () => new BadRequestError("That file was already used for another correction. Please upload it again.");

/**
 * Checks the file a request names before anything is written. The "not already attached" test comes BEFORE the object is read, because a refused
 * file is deleted and must never be one that another correction already holds.
 */
export async function verifyCorrectionDocument(adminId: string, input: CorrectionDocumentInput): Promise<VerifiedCorrectionDocument> {
  assertKeyUnder(input.objectKey, correctionFolderFor(adminId));
  if (await prisma.ledgerCorrection.findFirst({ where: { documentKey: input.objectKey }, select: { id: true } })) throw correctionFileAlreadyUsed();
  const found = await verifyUploadedObject(input.objectKey, { allowedMimeTypes: KYC_ALLOWED_MIME_TYPES, maxBytes: LEDGER_CORRECTION_DOCUMENT_MAX_BYTES });
  return { key: input.objectKey, name: displayName(input.fileName), contentType: found.contentType, sizeBytes: found.sizeBytes };
}

/** A link to the stored file that works for a minute, for an administrator. Each open is audited (ids only: never the file's name or content). */
export async function openCorrectionDocument(actor: { id: string; ip?: string | null }, correctionId: string) {
  const row = await prisma.ledgerCorrection.findUnique({ where: { id: correctionId }, select: { id: true, reference: true, documentKey: true, documentName: true, documentType: true, documentSize: true } });
  if (!row) throw new NotFoundError("Ledger correction");
  const viewUrl = await getPresignedGetUrl(row.documentKey, LEDGER_CORRECTION_DOCUMENT_LINK_SECONDS);
  await auditLog(prisma, { actor: actor.id, action: "ledger_correction_document_opened", entity: "ledger_correction", entityId: row.id, details: { reference: row.reference }, ip: actor.ip ?? undefined });
  return { document: { fileName: row.documentName, contentType: row.documentType, sizeBytes: row.documentSize }, viewUrl, expiresIn: LEDGER_CORRECTION_DOCUMENT_LINK_SECONDS };
}
