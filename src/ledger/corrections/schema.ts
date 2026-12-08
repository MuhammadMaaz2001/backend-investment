import { z } from "zod";
import { LedgerAccountType, LedgerCorrectionStatus, LedgerOwnerType } from "../../generated/prisma/client";
import { actorEntity } from "../../lib/actors";
import { optionalString } from "../../lib/zod";
import { KYC_ALLOWED_MIME_TYPES, LEDGER_CORRECTION_DOCUMENT_MAX_BYTES, LEDGER_CORRECTION_REASON_MIN_LENGTH } from "../../config/constants";
import { BRAND } from "../../config/brand";

// ==========================================================
// Manual ledger correction (/admin/ledger/corrections): a second person approves a balanced pair of entries between the company's share and
// a category's capital allocation. Roles: finance_admin | admin | super_admin raise and read; admin | super_admin decide (Approval Center).
// ==========================================================

const ownerTypeEnum = z.enum(Object.values(LedgerOwnerType) as [LedgerOwnerType, ...LedgerOwnerType[]]);
const accountTypeEnum = z.enum(Object.values(LedgerAccountType) as [LedgerAccountType, ...LedgerAccountType[]]);
const statusEnum = z.enum(Object.values(LedgerCorrectionStatus) as [LedgerCorrectionStatus, ...LedgerCorrectionStatus[]]);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be a date such as 2027-03-31").refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), "Must be a real date");

const legSchema = z
  .strictObject({
    ownerType: ownerTypeEnum.meta({ description: `\`platform\` (${BRAND.company}'s share) or \`category\` (a category's allocation). Any other owner is refused with 422.` }),
    ownerId: z.string().uuid().optional().meta({ description: "The category's id. Leave out for `platform`." }),
    accountType: accountTypeEnum.meta({ description: "`bricketx_share` for the platform, `category_allocation` for a category. Any other account is refused with 422." }),
  })
  .refine((leg) => leg.ownerType === "platform" || leg.ownerId !== undefined, { message: "Say which category this is (ownerId)", path: ["ownerId"] });

const amount = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "Must be an amount in dollars and cents, such as 1250.00")
  .refine((v) => parseFloat(v) > 0, "Must be greater than 0")
  .meta({ description: "USD, more than zero, at most two decimals. The same amount is debited from one account and credited to the other." });

export const correctionLegsSchema = z.strictObject({
  debit: legSchema.meta({ description: "The account debited." }),
  credit: legSchema.meta({ description: "The account credited. Not the same account as the debit." }),
  amount,
  relatesTo: optionalString(day.refine((s) => s <= new Date().toISOString().slice(0, 10), "Cannot be in the future")).meta({ description: "Optional: the day the correction is about. Stored for information only - the entries are always dated the day the correction is approved." }),
});
export type CorrectionLegsInput = z.infer<typeof correctionLegsSchema>;

export const correctionDocumentPresignSchema = z.strictObject({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.enum(KYC_ALLOWED_MIME_TYPES).meta({ description: "PDF, JPEG or PNG. The stored file is read back and its real type must match." }),
  sizeBytes: z.number().int().positive().max(LEDGER_CORRECTION_DOCUMENT_MAX_BYTES).meta({ description: "At most 10 MB. The stored file is measured again when the correction is raised." }),
});
export type CorrectionDocumentPresignInput = z.infer<typeof correctionDocumentPresignSchema>;

export const correctionDocumentInputSchema = z.strictObject({
  objectKey: z.string().min(1).max(1024).meta({ description: "The `objectKey` the document presign returned, after the file was uploaded to its `uploadUrl`. Must be one of the caller's own uploads and not already attached to another correction." }),
  fileName: z.string().trim().min(1).max(255).meta({ description: "The name to show for the file." }),
});
export type CorrectionDocumentInput = z.infer<typeof correctionDocumentInputSchema>;

export const raiseCorrectionSchema = correctionLegsSchema.extend({
  reason: z.string().trim().min(LEDGER_CORRECTION_REASON_MIN_LENGTH, "Say why (at least a few words)").max(2000).meta({ description: "Why the correction is needed. Shown to the approver and recorded in the audit log." }),
  document: correctionDocumentInputSchema.meta({ description: "Required: the document that supports the correction (a PDF, JPEG or PNG), uploaded through the document presign first. Recorded with the correction and never changed afterwards." }),
});
export type RaiseCorrectionInput = z.infer<typeof raiseCorrectionSchema>;

export const correctionIdParamSchema = z.object({ id: z.string().uuid() });

export const listCorrectionsQuerySchema = z.object({
  status: statusEnum.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListCorrectionsQueryInput = z.infer<typeof listCorrectionsQuerySchema>;

// ---------- Response shapes ----------

const legEntity = z.object({
  side: z.enum(["debit", "credit"]),
  ownerType: ownerTypeEnum,
  ownerId: z.string().uuid(),
  ownerName: z.string().meta({ description: `\`${BRAND.companyLabel}\`, or the category's name.` }),
  accountType: accountTypeEnum,
  accountName: z.string().meta({ description: `In words, e.g. \`${BRAND.companyLabel}'s share\` or \`Real Estate capital allocation\`.` }),
});

const reviewLegEntity = legEntity.extend({
  words: z.string().meta({ description: "What this leg does, in a sentence." }),
  balanceNow: z.string(),
  balanceAfter: z.string(),
});

export const correctionReviewEntity = z.object({
  debit: reviewLegEntity,
  credit: reviewLegEntity,
  aum: z.object({
    differenceNow: z.string().meta({ description: "The assets-under-management reconciliation difference as it stands." }),
    differenceAfter: z.string().meta({ description: "What it would be once this is posted." }),
    effect: z.string().meta({ description: "After less now. Always 0.00 for a correction that can be raised." }),
  }),
  problem: z.string().nullable().meta({ description: "Why this could not be posted right now (the books have moved since it was raised); null when it could." }),
});

export const correctionEntity = z.object({
  id: z.string().uuid(),
  reference: z.string().meta({ description: "LC-xxxxxxxx. Appears on the ledger entries as `Manual ledger correction LC-xxxxxxxx`." }),
  status: statusEnum,
  amount: z.string(),
  currency: z.string(),
  debit: legEntity,
  credit: legEntity,
  reason: z.string(),
  relatesTo: z.string().nullable(),
  document: z.object({ fileName: z.string(), contentType: z.string(), sizeBytes: z.number().int() }),
  requestedBy: actorEntity,
  decidedBy: actorEntity.nullable().meta({ description: "Who made the deciding approval or rejection (name and email as everywhere); null while it waits, and when the maker withdrew it." }),
  canWithdraw: z.boolean().meta({ description: "True only for the administrator who raised it, and only while it waits for approval." }),
  approvalRequestId: z.string().uuid(),
  ledgerTransactionId: z.string().uuid().nullable().meta({ description: "The ledger transaction, once posted." }),
  createdAt: z.string().datetime(),
  decidedAt: z.string().datetime().nullable(),
  postedAt: z.string().datetime().nullable(),
});

export const previewCorrectionResponseSchema = z.object({
  amount: z.string(),
  currency: z.string(),
  debit: reviewLegEntity,
  credit: reviewLegEntity,
  aum: correctionReviewEntity.shape.aum,
});

export const raiseCorrectionResponseSchema = z.object({
  correction: correctionEntity,
  approvalRequest: z.object({ id: z.string().uuid(), status: z.string(), directBySuperAdmin: z.boolean() }),
});

export const correctionDetailResponseSchema = z.object({
  correction: correctionEntity,
  review: correctionReviewEntity.nullable().meta({ description: "Balances now and after, only while the correction is waiting for approval." }),
});

export const listCorrectionsResponseSchema = z.object({
  corrections: z.array(correctionEntity),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
});

export const correctionAccountsResponseSchema = z.object({
  accounts: z.array(legEntity.omit({ side: true })).meta({ description: `${BRAND.Company}'s share first, then every active category by name. A category appears whether or not it has a ledger account yet. For a platform account use ownerId as given.` }),
});

export const correctionDocumentPresignResponseSchema = z.object({ uploadUrl: z.string(), objectKey: z.string(), expiresIn: z.number().int() });
export const correctionDocumentViewResponseSchema = z.object({
  document: z.object({ fileName: z.string(), contentType: z.string(), sizeBytes: z.number().int() }),
  viewUrl: z.string().meta({ description: "A link to the stored file that works for about one minute." }),
  expiresIn: z.number().int(),
});
