import { z } from "zod";
import { emailAddress, optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { AGENT_REFERRAL_CONSENT_MAX_BYTES, KYC_ALLOWED_MIME_TYPES } from "../config/constants";
import { PIPELINE_STAGES } from "./pipeline";

// ==========================================================
// Admin-facing agent endpoints (/admin/agents): the account lifecycle, the licence, lapse and reinstatement, an agent's book of investors,
// capability reviews, and the change-of-agent requests. ADMIN ONLY. Creating and managing an agent is for admin and super admin; every admin
// role may read.
// ==========================================================

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be a date such as 2027-03-31").refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), "Must be a real date");
const note = z.string().trim().min(5, "Say why (at least a few words)").max(1000);
const pagination = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };

export const agentIdParamSchema = z.object({ id: z.string().uuid() });

export const inviteAgentSchema = z.strictObject({
  email: emailAddress,
  name: z.string().trim().min(1).max(200),
  licenceNumber: optionalString(z.string().trim().max(100)),
  licenceAuthority: optionalString(z.string().trim().max(200)),
  licenceExpiresOn: optionalString(day).meta({ description: "The last day the licence is valid. The agent is lapsed the day after unless a renewal is recorded." }),
});
export type InviteAgentInput = z.infer<typeof inviteAgentSchema>;

export const setLicenceSchema = z
  .strictObject({
    licenceNumber: z.string().trim().max(100).nullable(),
    licenceAuthority: z.string().trim().max(200).nullable(),
    licenceExpiresOn: day.nullable(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, { message: "Send at least one of licenceNumber, licenceAuthority or licenceExpiresOn" });
export type SetLicenceInput = z.infer<typeof setLicenceSchema>;

export const lapseAgentSchema = z.strictObject({ note });
export type LapseAgentInput = z.infer<typeof lapseAgentSchema>;
export const reinstateAgentSchema = z.strictObject({ note });
export type ReinstateAgentInput = z.infer<typeof reinstateAgentSchema>;

export const consentDocumentPresignSchema = z.strictObject({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.enum(KYC_ALLOWED_MIME_TYPES).meta({ description: "PDF, JPEG or PNG. The stored file is read back and its real type must match." }),
  sizeBytes: z.number().int().positive().max(AGENT_REFERRAL_CONSENT_MAX_BYTES).meta({ description: "At most 10 MB. The stored file is measured again when the request is raised." }),
});
export type ConsentDocumentPresignInput = z.infer<typeof consentDocumentPresignSchema>;

export const consentDocumentInputSchema = z.strictObject({
  objectKey: z.string().min(1).max(1024).meta({ description: "The `objectKey` the consent-document presign returned, after the file was uploaded to its `uploadUrl`. Must be one of the caller's own uploads and not already attached to another change." }),
  fileName: z.string().trim().min(1).max(255).meta({ description: "The name to show for the file." }),
});
export type ConsentDocumentInput = z.infer<typeof consentDocumentInputSchema>;

export const linkIdParamSchema = z.object({ linkId: z.string().uuid() });

export const requestLinkSchema = z.strictObject({
  investorId: z.string().uuid(),
  agentId: z.string().uuid().meta({ description: "The agent (agent profile id) the investor is to be linked to." }),
  effectiveFrom: day.meta({ description: "From this day, investments the investor commits follow the new agent. Today or later. Commission already earned never moves." }),
  reason: note,
  consentMethod: z.string().trim().min(2).max(100).meta({ description: "How the investor gave consent, e.g. written, email, recorded call." }),
  consentRecordedOn: day.meta({ description: "The day the investor gave consent. Not in the future." }),
  consentNote: optionalString(z.string().trim().max(1000)),
  consentDocument: consentDocumentInputSchema.optional().meta({ description: "Optional: the document that proves the consent (a PDF, JPEG or PNG), uploaded through the consent-document presign first. Recorded with the request and never changed afterwards." }),
});
export type RequestLinkInput = z.infer<typeof requestLinkSchema>;

export const listAgentsQuerySchema = z.object({
  status: optionalString(z.enum(["invited", "active", "deactivated"])),
  lapsed: optionalString(z.enum(["true", "false"])),
  search: optionalString(z.string().trim().max(100)),
  ...pagination,
});
export type ListAgentsQueryInput = z.infer<typeof listAgentsQuerySchema>;

export const listAgentInvestorsQuerySchema = z.object({ stage: optionalString(z.enum(PIPELINE_STAGES)), search: optionalString(z.string().trim().max(100)), ...pagination });
export type ListAgentInvestorsQueryInput = z.infer<typeof listAgentInvestorsQuerySchema>;

export const listLinksQuerySchema = z.object({
  investorId: optionalString(z.string().uuid()),
  agentId: optionalString(z.string().uuid()),
  status: optionalString(z.enum(["pending_approval", "approved", "superseded", "rejected", "withdrawn"])),
  ...pagination,
});
export type ListLinksQueryInput = z.infer<typeof listLinksQuerySchema>;

// --- response shapes (openapi/agentsPaths.ts) ---

export const agentEntity = z.object({
  id: z.string().uuid().meta({ description: "The agent profile id (used by every agent endpoint and as the ledger owner)." }),
  userId: z.string().uuid(),
  code: z.string().meta({ description: "The referral code investors enter at sign-up." }),
  name: z.string().nullable(),
  email: z.string().email(),
  status: z.enum(["invited", "active", "deactivated"]).meta({ description: "invited = no password set yet; deactivated = cannot sign in (commission still accrues; payment is held)." }),
  mfaEnrolled: z.boolean().meta({ description: "Agents no longer use two-factor sign-in: true only for an agent who set it up before that changed, and nothing asks for it." }),
  lastSignInAt: z.string().datetime().nullable(),
  invitationExpiresAt: z.string().datetime().nullable(),
  licence: z.object({ number: z.string().nullable(), authority: z.string().nullable(), expiresOn: z.string().nullable(), daysToExpiry: z.number().int().nullable(), expired: z.boolean() }),
  lapse: z.object({ lapsedAt: z.string().datetime(), reason: z.enum(["licence_expired", "capability_target_missed", "admin_set"]), note: z.string().nullable(), by: actorEntity.nullable() }).nullable(),
  investors: z.number().int().meta({ description: "Investors currently linked to the agent." }),
  createdAt: z.string().datetime(),
});

export const agentDetailEntity = agentEntity.extend({
  pipeline: z.record(z.string(), z.number().int()).meta({ description: "How many linked investors are at each stage." }),
  capital: z.object({ introduced: z.string(), active: z.string() }).meta({ description: "Introduced = the capital of every assessed investment; active = the capital of investments that are active now." }),
  commissions: z.object({ accrued: z.string(), pendingApproval: z.string(), approved: z.string(), paid: z.string(), clawedBack: z.string(), owedBack: z.string() }),
  bank: z.object({ status: z.enum(["none", "validated", "not_validated", "refused"]), changedAt: z.string().datetime().nullable() }),
  capability: z.object({
    periodStartedOn: z.string().nullable(),
    reviewMonths: z.number().int().nullable(),
    targetInvestors: z.number().int().nullable(),
    targetClearedCapital: z.string().nullable(),
    progress: z.object({ eligibleInvestors: z.number().int(), clearedCapital: z.string() }).nullable(),
  }),
});

export const agentInvestorEntity = z.object({
  investorId: z.string().uuid(),
  name: z.string(),
  email: z.string().email(),
  rfid: z.string().nullable(),
  country: z.string().nullable(),
  stage: z.enum(PIPELINE_STAGES),
  flags: z.object({ kycRejected: z.boolean(), accountClosed: z.boolean() }),
  linkedSince: z.string().datetime().nullable(),
  activeCapital: z.string(),
});

export const agentLinkEntity = z.object({
  id: z.string().uuid(),
  investor: z.object({ id: z.string().uuid(), name: z.string(), rfid: z.string().nullable() }),
  agent: z.object({ id: z.string().uuid(), code: z.string(), name: z.string().nullable() }).nullable(),
  previousAgent: z.object({ id: z.string().uuid(), code: z.string(), name: z.string().nullable() }).nullable(),
  source: z.enum(["referral_code", "admin_assignment", "admin_relink"]),
  status: z.enum(["pending_approval", "approved", "superseded", "rejected", "withdrawn"]),
  effectiveFrom: z.string(),
  appliedAt: z.string().datetime().nullable(),
  reason: z.string().nullable(),
  consent: z.object({
    given: z.boolean(),
    method: z.string().nullable(),
    recordedOn: z.string().nullable(),
    note: z.string().nullable(),
    hasDocument: z.boolean().meta({ description: "Whether a consent document was uploaded with the request. Only an admin or super admin can open it (GET /admin/agents/links/{linkId}/consent-document)." }),
  }),
  requestedBy: actorEntity.nullable(),
  approvalRequestId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
});

export const consentDocumentPresignResponseSchema = z.object({ uploadUrl: z.string(), objectKey: z.string(), expiresIn: z.number().int() });
export const consentDocumentViewResponseSchema = z.object({
  document: z.object({ fileName: z.string(), contentType: z.string(), sizeBytes: z.number().int() }),
  viewUrl: z.string().meta({ description: "A short-lived link to the stored file (about five minutes)." }),
  expiresIn: z.number().int(),
});

export const capabilityPeriodEntity = z.object({
  id: z.string().uuid(),
  periodStart: z.string(),
  periodEnd: z.string(),
  eligibleInvestors: z.number().int(),
  clearedCapital: z.string(),
  targetInvestors: z.number().int().nullable(),
  targetClearedCapital: z.string().nullable(),
  met: z.boolean(),
  evaluatedAt: z.string().datetime(),
});

export const lapseEventEntity = z.object({
  id: z.string().uuid(),
  type: z.enum(["lapsed", "reinstated"]),
  reason: z.enum(["licence_expired", "capability_target_missed", "admin_set"]).nullable(),
  note: z.string().nullable(),
  by: actorEntity.nullable(),
  createdAt: z.string().datetime(),
});
