import { z } from "zod";
import { KycDocCategory } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";

/** Whose document a request asks for, as the API names it. "investor" is the applicant's own; "ubo" covers a company's UBO and an individual's beneficial owner. */
export const DOCUMENT_REQUEST_OWNER_TYPES = ["investor", "director", "ubo", "company"] as const;
export type DocumentRequestOwnerType = (typeof DOCUMENT_REQUEST_OWNER_TYPES)[number];
export const DOCUMENT_REQUEST_STATUSES = ["open", "submitted", "fulfilled", "cancelled"] as const;

const categoryEnum = z.enum(Object.values(KycDocCategory) as [KycDocCategory, ...KycDocCategory[]]);

export const createDocumentRequestSchema = z
  .object({
    ownerType: z.enum(DOCUMENT_REQUEST_OWNER_TYPES),
    ownerId: optionalString(z.string().uuid().nullable()).meta({ description: "The director's, UBO's or beneficial owner's id (required for director and ubo). Optional for company (the case's company record), not sent for investor." }),
    category: categoryEnum,
    replacesDocumentId: optionalString(z.string().uuid().nullable()).meta({ description: "The document on this case the new one replaces: same owner and category, not already replaced. It is superseded when the new one is verified." }),
    reason: z.string().trim().min(1).max(1000).meta({ description: "Shown to the investor as written: what is needed and why." }),
  })
  .refine((d) => !(d.ownerType === "director" || d.ownerType === "ubo") || !!d.ownerId, { message: "ownerId is required for a director or UBO", path: ["ownerId"] })
  .refine((d) => d.ownerType !== "investor" || !d.ownerId, { message: "ownerId is not sent for the investor's own document", path: ["ownerId"] });
export type CreateDocumentRequestInput = z.infer<typeof createDocumentRequestSchema>;

export const cancelDocumentRequestSchema = z.object({
  note: optionalString(z.string().trim().max(1000)).meta({ description: "Internal; kept on the request for admins, never shown to the investor." }),
});
export type CancelDocumentRequestInput = z.infer<typeof cancelDocumentRequestSchema>;

export const documentRequestParamSchema = z.object({ kycId: z.string().uuid(), requestId: z.string().uuid() });

const investorDocumentRequestFields = {
  id: z.string().uuid(),
  kycProfileId: z.string().uuid(),
  ownerType: z.enum(DOCUMENT_REQUEST_OWNER_TYPES),
  ownerId: z.string().uuid().nullable().meta({ description: "Null for the investor's own document. For a company, its company record id; else the director's, UBO's or beneficial owner's id." }),
  ownerLabel: z.string().meta({ description: 'Whose document, for display: "You" (investor) or "Investor: <name>" (admin), "Director: <name>", "UBO: <name>", "Beneficial owner: <name>", "Company".' }),
  category: categoryEnum,
  replacesDocumentId: z.string().uuid().nullable(),
  reason: z.string(),
  status: z.enum(DOCUMENT_REQUEST_STATUSES).meta({ description: "open: waiting for an upload (again after a rejected one); submitted: uploaded, waiting for compliance; fulfilled: verified; cancelled." }),
  rejectionReason: z.string().nullable().meta({ description: "Why the last upload was not accepted, while the request is open again; null otherwise." }),
  submittedDocumentId: z.string().uuid().nullable(),
  createdAt: z.string().meta({ description: "ISO 8601 timestamp (UTC)" }),
  submittedAt: z.string().nullable(),
  fulfilledAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
};

export const investorDocumentRequestEntity = z.object(investorDocumentRequestFields).meta({ id: "KycDocumentRequestInvestor" });
export const adminDocumentRequestEntity = z
  .object({
    ...investorDocumentRequestFields,
    requestedBy: actorEntity,
  })
  .meta({ id: "KycDocumentRequestAdmin" });

export const adminDocumentRequestResponseSchema = z.object({ request: adminDocumentRequestEntity });
export const adminDocumentRequestListSchema = z.object({ requests: z.array(adminDocumentRequestEntity) });
export const investorDocumentRequestListSchema = z.object({ requests: z.array(investorDocumentRequestEntity) });
