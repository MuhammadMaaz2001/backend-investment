import { randomUUID } from "crypto";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { assertKeyUnder, safeKeyFileName, verifyUploadedObject } from "../uploads/verify";
import { deleteObject, getPresignedGetUrl, getPresignedPutUrl } from "../lib/s3";
import { resolveOwnInvestorProfile } from "../investors/service";
import { EDITABLE_STATUSES, toInvestorSafeDocument } from "../kyc/service";
import { AppError, BadRequestError, ConflictError, NotFoundError } from "../errors/AppError";
import { KYC_ALLOWED_MIME_TYPES, KYC_MAX_FILE_SIZE_BYTES, S3_PRESIGN_EXPIRY_SECONDS } from "../config/constants";
import { KycDocCategory, KycDocOwnerType, KycProfileStatus, Prisma } from "../generated/prisma/client";
import { PresignInput, RegisterDocumentInput } from "./schema";
import { findOpenRequestForUpload, markRequestSubmittedInTx } from "../kyc/documentRequests";
import { enqueueDispatch } from "../notifications/service";

async function getOrCreateKycProfile(investorId: string) {
  const existing = await prisma.kycProfile.findUnique({ where: { investorId } });
  if (existing) return existing;
  return prisma.kycProfile.create({
    data: { investorId, status: "draft", currentStep: "basic_info", updatedAt: new Date() },
  });
}

// Confirms ownerId (a director/UBO/beneficial-owner/company row) actually belongs to
// this investor's own KYC case — prevents attaching docs to someone else's records.
async function assertOwnerBelongsToInvestor(investorId: string, ownerType: string, ownerId: string) {
  switch (ownerType) {
    case KycDocOwnerType.director: {
      const row = await prisma.companyDirector.findFirst({
        where: { id: ownerId, companyKyc: { kycProfile: { investorId } } },
      });
      if (!row) throw new NotFoundError("Director");
      return;
    }
    case KycDocOwnerType.ubo: {
      const row = await prisma.uboRecord.findFirst({
        where: { id: ownerId, companyKyc: { kycProfile: { investorId } } },
      });
      if (!row) throw new NotFoundError("UBO record");
      return;
    }
    case KycDocOwnerType.beneficial_owner: {
      const row = await prisma.beneficialOwner.findFirst({
        where: { id: ownerId, kycProfile: { investorId } },
      });
      if (!row) throw new NotFoundError("Beneficial owner");
      return;
    }
    case KycDocOwnerType.company: {
      const row = await prisma.companyKyc.findFirst({
        where: { id: ownerId, kycProfile: { investorId } },
      });
      if (!row) throw new NotFoundError("Company KYC record");
      return;
    }
  }
}

// current_step advances identity -> address -> source_of_funds as required category
// docs land, per B6 spec. Only ever moves forward, and only from the step it gates.
// A business applicant's "identity" step is satisfied by a category="company" doc (company
// reg cert etc, per KycDocCategory) — category="identity" is for personal ID docs and isn't
// realistically ever uploaded at the applicant level for a business case.
async function advanceStepForDocumentCategory(
  tx: Prisma.TransactionClient,
  kycProfileId: string,
  currentStep: string | null,
  kycType: string | null,
  category: string,
) {
  const identityStepCategory = kycType === "business" ? KycDocCategory.company : KycDocCategory.identity;

  if (currentStep === "identity" && category === identityStepCategory) {
    await tx.kycProfile.update({
      where: { id: kycProfileId },
      data: { currentStep: "address", updatedAt: new Date() },
    });
  } else if (currentStep === "address" && category === KycDocCategory.address) {
    await tx.kycProfile.update({
      where: { id: kycProfileId },
      data: { currentStep: "source_of_funds", updatedAt: new Date() },
    });
  }
}

// An approved case takes a new document only for an open document request compliance raised (kyc/documentRequests.ts), named by `requestId`
// and for the same owner and category. Checked at presign, at registration, and again under the case's row lock (and the request's) in the
// registering transaction, so an approval or a cancellation landing in between still wins. A `requestId` on any case must match likewise
// (category), and it decides the owner too.
const UPLOADS_CLOSED_MESSAGE =
  "Your verification is complete, so documents can't be added or replaced here. If one of your documents needs updating, please contact us.";

function refuseUploadsWhenApproved(status: KycProfileStatus, requestId: string | undefined): void {
  if (status === "approved" && !requestId) throw new AppError(409, "KYC_DOCUMENTS_LOCKED", UPLOADS_CLOSED_MESSAGE);
}

interface UploadOwner {
  ownerType: KycDocOwnerType;
  ownerId: string;
}

// Without a requestId the client names the owner. With one, the owner is the open request's (kyc/documentRequests.ts) and anything the
// client sent for it is ignored: it can't contradict what compliance asked for, and needn't know ubo from beneficial_owner.
async function ownerNamedByClient(investorId: string, input: { ownerType?: KycDocOwnerType; ownerId?: string }): Promise<UploadOwner> {
  if (!input.ownerType) throw new BadRequestError("ownerType is required unless requestId is sent");
  if (input.ownerType === KycDocOwnerType.applicant) return { ownerType: input.ownerType, ownerId: investorId };
  if (!input.ownerId) throw new BadRequestError("ownerId is required for this ownerType");
  await assertOwnerBelongsToInvestor(investorId, input.ownerType, input.ownerId);
  return { ownerType: input.ownerType, ownerId: input.ownerId };
}

// B5
export async function presignUpload(userId: string, input: PresignInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await prisma.kycProfile.findUnique({ where: { investorId: investor.id }, select: { id: true, status: true } });
  if (profile) refuseUploadsWhenApproved(profile.status, input.requestId);

  let owner: UploadOwner;
  if (input.requestId) {
    if (!profile) throw new AppError(409, "KYC_DOCUMENTS_LOCKED", UPLOADS_CLOSED_MESSAGE);
    owner = await findOpenRequestForUpload(prisma, profile.id, investor.id, input.requestId, input.category);
    if (owner.ownerType !== KycDocOwnerType.applicant) await assertOwnerBelongsToInvestor(investor.id, owner.ownerType, owner.ownerId);
  } else {
    owner = await ownerNamedByClient(investor.id, input);
  }

  if (input.sizeBytes > KYC_MAX_FILE_SIZE_BYTES) {
    throw new BadRequestError("File exceeds maximum allowed size");
  }
  if (!(KYC_ALLOWED_MIME_TYPES as readonly string[]).includes(input.mimeType)) {
    throw new BadRequestError("Unsupported file type");
  }

  const safeName = safeKeyFileName(input.fileName);
  const objectKey = `kyc/${investor.id}/${owner.ownerType}/${input.category}/${randomUUID()}-${safeName}`;

  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);

  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

// B6
export async function registerDocument(userId: string, input: RegisterDocumentInput, ip?: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await getOrCreateKycProfile(investor.id);

  // Under this investor's own folder, no path tricks, and the stored object really is a document of an allowed type and size.
  assertKeyUnder(input.objectKey, `kyc/${investor.id}/`);

  // Nothing to attach the file to: it is removed (never one a document already uses).
  const discardUnattached = async () => {
    const attached = await prisma.kycDocument.findFirst({ where: { fileUrl: input.objectKey }, select: { id: true } });
    if (!attached) await deleteObject(input.objectKey);
  };

  let owner: UploadOwner;
  if (input.requestId) {
    try {
      refuseUploadsWhenApproved(profile.status, input.requestId);
      owner = await findOpenRequestForUpload(prisma, profile.id, investor.id, input.requestId, input.category);
    } catch (err) {
      await discardUnattached();
      throw err;
    }
    if (owner.ownerType !== KycDocOwnerType.applicant) await assertOwnerBelongsToInvestor(investor.id, owner.ownerType, owner.ownerId);
  } else {
    owner = await ownerNamedByClient(investor.id, input);
    if (profile.status === "approved") {
      try {
        refuseUploadsWhenApproved(profile.status, input.requestId);
      } catch (err) {
        await discardUnattached();
        throw err;
      }
    }
  }

  await verifyUploadedObject(input.objectKey, { allowedMimeTypes: KYC_ALLOWED_MIME_TYPES, maxBytes: KYC_MAX_FILE_SIZE_BYTES });

  const notificationIds: string[] = [];
  const document = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ status: KycProfileStatus }[]>`SELECT status::text AS status FROM kyc_profiles WHERE id = ${profile.id}::uuid FOR SHARE`;
    refuseUploadsWhenApproved(locked[0]?.status ?? profile.status, input.requestId);
    const asked = input.requestId ? await findOpenRequestForUpload(tx, profile.id, investor.id, input.requestId, input.category, true) : null;
    const request = asked?.request ?? null;
    const stored = asked ?? owner;
    const doc = await tx.kycDocument.create({
      data: {
        kycProfileId: profile.id,
        ownerType: stored.ownerType,
        ownerId: stored.ownerId,
        documentType: input.documentType,
        category: input.category,
        fileUrl: input.objectKey,
        status: "pending",
        uploadedAt: new Date(),
      },
    });

    await advanceStepForDocumentCategory(tx, profile.id, profile.currentStep, profile.kycType, input.category);
    if (request) notificationIds.push(...(await markRequestSubmittedInTx(tx, request, doc.id)));
    await auditLog(tx, { actor: userId, action: "kyc_document_uploaded", entity: "kyc_document", entityId: doc.id, details: { kycProfileId: profile.id, ownerType: stored.ownerType, documentType: input.documentType, category: input.category, documentRequestId: request?.id ?? null }, ip });

    return doc;
  });
  await enqueueDispatch(notificationIds);

  return { document: toInvestorSafeDocument(document) };
}

// B7
export async function getDownloadUrl(userId: string, documentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);

  const document = await prisma.kycDocument.findFirst({
    where: { id: documentId, kycProfile: { investorId: investor.id } },
  });
  if (!document) throw new NotFoundError("Document");

  const url = await getPresignedGetUrl(document.fileUrl, S3_PRESIGN_EXPIRY_SECONDS);
  return { url };
}

// B10 — post-spec addition: lets an investor clear an uploaded document's slot so it can be
// replaced (the frontend follows this with a normal B5/B6 presign+register to upload the
// replacement — this endpoint only clears, it doesn't handle the re-upload itself). Ownership-
// scoped via the same findFirst-through-kycProfile pattern B7's download uses.
//
// Guarded by the exact same EDITABLE_STATUSES list kyc/service.ts's B2-B9 edits already use
// (draft | more_info_requested) — imported rather than duplicated so the two can't drift.
// Deliberately a 409 (ConflictError), not the 400 (BadRequestError) kyc/service.ts's own
// assertEditable uses for the same underlying condition — this was requested explicitly as
// 403/409 for this endpoint, and 409 Conflict is the more semantically correct of the two for
// "the resource's current state precludes this action" (as opposed to 403's "you're not
// allowed to do this at all"). Doesn't touch the underlying S3 object — only asked to clear
// the DB row, and deleting from S3 wasn't part of the ask.
function assertDocumentDeletable(status: KycProfileStatus) {
  if (!EDITABLE_STATUSES.includes(status)) {
    throw new ConflictError(`Cannot delete a document while KYC status is "${status}"`);
  }
}

export async function deleteDocument(userId: string, documentId: string, ip?: string) {
  const investor = await resolveOwnInvestorProfile(userId);

  const document = await prisma.kycDocument.findFirst({
    where: { id: documentId, kycProfile: { investorId: investor.id } },
    include: { kycProfile: true },
  });
  if (!document) throw new NotFoundError("Document");

  assertDocumentDeletable(document.kycProfile.status);

  await prisma.$transaction(async (tx) => {
    await tx.kycDocument.delete({ where: { id: documentId } });
    await auditLog(tx, { actor: userId, action: "kyc_document_deleted", entity: "kyc_document", entityId: documentId, details: { kycProfileId: document.kycProfileId, ownerType: document.ownerType, documentType: document.documentType, category: document.category, kycStatus: document.kycProfile.status }, ip });
  });
  return { deleted: true };
}
