import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { getPresignedGetUrl, getPresignedPutUrl } from "../lib/s3";
import { assertKeyUnder, safeKeyFileName, verifyUploadedObject } from "../uploads/verify";
import { AGENT_REFERRAL_CONSENT_MAX_BYTES, KYC_ALLOWED_MIME_TYPES, S3_PRESIGN_EXPIRY_SECONDS } from "../config/constants";
import { BadRequestError, NotFoundError } from "../errors/AppError";
import type { ConsentDocumentInput, ConsentDocumentPresignInput } from "./adminSchema";

/**
 * The document that proves an investor's consent to a change of agent (agent_referral:relink). The administrator who raises the change uploads
 * it, and it is held to the same checks as every other upload: minted into the caller's OWN folder, a key that is safe and not already attached
 * to another change, then the stored object is read back (exists, within the limit, an allowed type that its first bytes agree with, the scan
 * hook; a refused file is deleted). What is kept is what was found, never what the client claimed. It is set when the change is raised and never
 * changes afterwards (a trigger), is private (an admin or super admin opens it through a short-lived link, and each open is audited), and no
 * response outside the approval detail and that one route names it.
 */

/** The folder an administrator's consent uploads are minted in: their own, so a key can be checked as belonging to the caller. */
export const consentFolderFor = (adminId: string) => `agent-referral-consent/${adminId}/`;

/** A name to show for a file: no path, no control characters. The object key is built separately and never from this. */
function displayName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\/]/g, "_").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 255) : "file";
}

export interface VerifiedConsentDocument {
  key: string;
  name: string;
  contentType: string;
  sizeBytes: number;
}

/** A presigned upload into the administrator's own folder. Nothing is stored in the database until the change is raised. */
export async function presignConsentDocument(adminId: string, input: ConsentDocumentPresignInput) {
  const safeName = safeKeyFileName(input.fileName);
  const objectKey = `${consentFolderFor(adminId)}${randomUUID()}-${safeName}`;
  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);
  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

export const consentFileAlreadyUsed = () => new BadRequestError("That file was already used for another change of agent. Please upload it again.");

/**
 * Checks the file a request names before anything is written. The "not already attached" test comes BEFORE the object is read, because a
 * refused file is deleted and must never be one that another change already holds.
 */
export async function verifyConsentDocument(adminId: string, input: ConsentDocumentInput): Promise<VerifiedConsentDocument> {
  assertKeyUnder(input.objectKey, consentFolderFor(adminId));
  if (await prisma.agentReferralLink.findFirst({ where: { consentDocumentKey: input.objectKey }, select: { id: true } })) throw consentFileAlreadyUsed();
  const found = await verifyUploadedObject(input.objectKey, { allowedMimeTypes: KYC_ALLOWED_MIME_TYPES, maxBytes: AGENT_REFERRAL_CONSENT_MAX_BYTES });
  return { key: input.objectKey, name: displayName(input.fileName), contentType: found.contentType, sizeBytes: found.sizeBytes };
}

/** A short-lived link to the stored file, for an administrator. Each open is audited (ids only: never the file's name or content). */
export async function openConsentDocument(actor: { id: string; ip?: string | null }, linkId: string) {
  const link = await prisma.agentReferralLink.findUnique({
    where: { id: linkId },
    select: { id: true, investorId: true, agentId: true, consentDocumentKey: true, consentDocumentName: true, consentDocumentType: true, consentDocumentSize: true },
  });
  if (!link || !link.consentDocumentKey || !link.consentDocumentName || !link.consentDocumentType || link.consentDocumentSize === null) throw new NotFoundError("Consent document");
  const viewUrl = await getPresignedGetUrl(link.consentDocumentKey, S3_PRESIGN_EXPIRY_SECONDS);
  await auditLog(prisma, { actor: actor.id, action: "agent_referral_consent_opened", entity: "agent_referral_link", entityId: link.id, details: { investorId: link.investorId, agentId: link.agentId }, ip: actor.ip ?? undefined });
  return { document: { fileName: link.consentDocumentName, contentType: link.consentDocumentType, sizeBytes: link.consentDocumentSize }, viewUrl, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}
