import { z } from "zod";
import { KycDocCategory, KycDocOwnerType, KycDocumentType } from "../generated/prisma/client";
import { kycDocumentInvestorEntity } from "../openapi/entities";
import { optionalString } from "../lib/zod";

const documentTypeEnum = z.enum(
  Object.values(KycDocumentType) as [KycDocumentType, ...KycDocumentType[]],
);
const categoryEnum = z.enum(Object.values(KycDocCategory) as [KycDocCategory, ...KycDocCategory[]]);
const ownerTypeEnum = z.enum(
  Object.values(KycDocOwnerType) as [KycDocOwnerType, ...KycDocOwnerType[]],
);

const OWNER_TYPE_DESCRIPTION = "Whose document this is. Required unless `requestId` is sent; with a `requestId` the owner is taken from that request and this is ignored.";
const OWNER_ID_DESCRIPTION = "The director, UBO, beneficial owner or company record. Required for those owner types unless `requestId` is sent; with a `requestId` it is ignored.";
const REQUEST_ID_DESCRIPTION =
  "The open document request this upload answers (GET /kyc/me/document-requests). Required once the caller's KYC is approved; its category must match. The owner (type and id) is taken from the request, so `ownerType` and `ownerId` are not needed and are ignored.";
const ownerTypeRequired = { message: "ownerType is required unless requestId is sent", path: ["ownerType"] };

export const presignSchema = z
  .object({
    documentType: documentTypeEnum,
    category: categoryEnum,
    ownerType: optionalString(ownerTypeEnum).meta({ description: OWNER_TYPE_DESCRIPTION }),
    ownerId: optionalString(z.string().uuid()).meta({ description: OWNER_ID_DESCRIPTION }),
    fileName: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(100),
    sizeBytes: z.number().int().positive(),
    requestId: optionalString(z.string().uuid()).meta({ description: REQUEST_ID_DESCRIPTION }),
  })
  .refine((d) => !!d.ownerType || !!d.requestId, ownerTypeRequired);
export type PresignInput = z.infer<typeof presignSchema>;

export const documentIdParamSchema = z.object({ id: z.string().uuid() });

export const registerDocumentSchema = z
  .object({
    objectKey: z.string().min(1),
    documentType: documentTypeEnum,
    category: categoryEnum,
    ownerType: optionalString(ownerTypeEnum).meta({ description: OWNER_TYPE_DESCRIPTION }),
    ownerId: optionalString(z.string().uuid()).meta({ description: OWNER_ID_DESCRIPTION }),
    requestId: optionalString(z.string().uuid()).meta({ description: REQUEST_ID_DESCRIPTION }),
  })
  .refine((d) => !!d.ownerType || !!d.requestId, ownerTypeRequired);
export type RegisterDocumentInput = z.infer<typeof registerDocumentSchema>;

// --- Response shapes (openapi/document.ts only — not used for request validation) ---

// B5
export const presignResponseSchema = z.object({
  uploadUrl: z.string().meta({ description: "Pre-signed S3 PUT url — upload the file directly to this, not to the API" }),
  objectKey: z.string(),
  expiresIn: z.number().int(),
});

// B6 — investor-safe projection (omits kyc_documents.notes, see CLAUDE.md's kyc_documents
// field classification)
export const registerDocumentResponseSchema = z.object({
  document: kycDocumentInvestorEntity,
});

// B7
export const downloadResponseSchema = z.object({
  url: z.string().meta({ description: "Pre-signed S3 GET url, short-lived" }),
});

// B10
export const deleteDocumentResponseSchema = z.object({
  deleted: z.literal(true),
});
