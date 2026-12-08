import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { AppError, ConflictError, ForbiddenError, NotFoundError } from "../errors/AppError";
import { COMPLIANCE_ROLES } from "../config/constants";
import { KycDocOwnerType, Prisma, type KycDocCategory, type KycDocumentRequest } from "../generated/prisma/client";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { resolveOwnInvestorProfile } from "../investors/service";
import { lockKycCase } from "./caseLock";
import type { CancelDocumentRequestInput, CreateDocumentRequestInput, DocumentRequestOwnerType } from "./documentRequestSchema";

/**
 * Document requests (management, October 28): when a document on an APPROVED case expires or is about to (or compliance needs another for
 * any reason), compliance asks the investor for a new one through the portal. The case stays approved throughout, and nothing here blocks
 * an investment, payout or withdrawal.
 *
 *   open --(the investor uploads a document naming the request)--> submitted
 *   submitted --(compliance verifies that document)--> fulfilled: the document it replaces is superseded, same transaction
 *   submitted --(compliance rejects it, with a reason)--> open again, `rejectionReason` set, the investor told
 *   open | submitted --(compliance cancels)--> cancelled: a submitted document still pending is rejected with it
 *
 * An approved case takes an upload only with a matching open request (documents/service.ts). Locks: the case (lockKycCase, or FOR SHARE on
 * an upload), then the document, then the request. Fulfilled and cancelled rows are frozen (trigger). Audited: requested, cancelled,
 * fulfilled, rejected. Notifications carry the case id alone; the reason is read in the portal, never in an email.
 */

const CANCELLED_DOCUMENT_REASON = "Request cancelled by compliance";

/** Who acts: the router admits only COMPLIANCE_ROLES; checked here too (defense in depth, as every compliance write is). */
export interface DocumentRequestActor {
  id: string;
  roles: string[];
}

function assertCompliance(actor: DocumentRequestActor): void {
  if (!actor.roles.some((r) => (COMPLIANCE_ROLES as readonly string[]).includes(r))) {
    throw new ForbiddenError("Only a compliance admin, an admin or the super admin may do this");
  }
}

// --- Owners: the API's four names <-> the owner types the case's documents use ---

interface CaseOwners {
  investorName: string;
  companyKycId: string | null;
  directors: { id: string; fullName: string }[];
  uboRecords: { id: string; fullName: string }[];
  beneficialOwners: { id: string; fullName: string }[];
}

const CASE_OWNERS_INCLUDE = {
  investor: { select: { fullName: true } },
  companyKyc: { select: { id: true, directors: { select: { id: true, fullName: true } }, uboRecords: { select: { id: true, fullName: true } } } },
  beneficialOwners: { select: { id: true, fullName: true } },
} as const;

function caseOwnersOf(profile: {
  fullLegalName: string | null;
  investor: { fullName: string };
  companyKyc: { id: string; directors: { id: string; fullName: string }[]; uboRecords: { id: string; fullName: string }[] } | null;
  beneficialOwners: { id: string; fullName: string }[];
}): CaseOwners {
  return {
    investorName: profile.fullLegalName ?? profile.investor.fullName,
    companyKycId: profile.companyKyc?.id ?? null,
    directors: profile.companyKyc?.directors ?? [],
    uboRecords: profile.companyKyc?.uboRecords ?? [],
    beneficialOwners: profile.beneficialOwners,
  };
}

const API_OWNER: Record<string, DocumentRequestOwnerType> = {
  applicant: "investor",
  director: "director",
  ubo: "ubo",
  beneficial_owner: "ubo",
  company: "company",
};

function ownerLabel(row: Pick<KycDocumentRequest, "ownerType" | "ownerId">, owners: CaseOwners, audience: "admin" | "investor"): string {
  const nameIn = (list: { id: string; fullName: string }[]) => list.find((p) => p.id === row.ownerId)?.fullName;
  const named = (role: string, name: string | undefined) => (name ? `${role}: ${name}` : role);
  switch (row.ownerType) {
    case "applicant":
      return audience === "investor" ? "You" : `Investor: ${owners.investorName}`;
    case "director":
      return named("Director", nameIn(owners.directors));
    case "ubo":
      return named("UBO", nameIn(owners.uboRecords));
    case "beneficial_owner":
      return named("Beneficial owner", nameIn(owners.beneficialOwners));
    default:
      return "Company";
  }
}

/** The stored owner type and id for what compliance asked for; 404 for an id that is not on this case, 422 for an owner the case cannot have. */
function resolveOwner(input: CreateDocumentRequestInput, owners: CaseOwners): { ownerType: KycDocOwnerType; ownerId: string | null } {
  switch (input.ownerType) {
    case "investor":
      return { ownerType: KycDocOwnerType.applicant, ownerId: null };
    case "company":
      if (!owners.companyKycId) throw new AppError(422, "DOCUMENT_REQUEST_OWNER_INVALID", "This case has no company, so a company document can't be requested.");
      if (input.ownerId && input.ownerId !== owners.companyKycId) throw new NotFoundError("Company");
      return { ownerType: KycDocOwnerType.company, ownerId: owners.companyKycId };
    case "director":
      if (!owners.directors.some((d) => d.id === input.ownerId)) throw new NotFoundError("Director");
      return { ownerType: KycDocOwnerType.director, ownerId: input.ownerId! };
    case "ubo":
      // A company's UBO record or an individual's beneficial owner: the owner type their own documents use, so an upload matches.
      if (owners.uboRecords.some((u) => u.id === input.ownerId)) return { ownerType: KycDocOwnerType.ubo, ownerId: input.ownerId! };
      if (owners.beneficialOwners.some((b) => b.id === input.ownerId)) return { ownerType: KycDocOwnerType.beneficial_owner, ownerId: input.ownerId! };
      throw new NotFoundError("UBO");
  }
}

// --- Shapes ---

function investorShape(row: KycDocumentRequest, owners: CaseOwners, audience: "admin" | "investor" = "investor") {
  return {
    id: row.id,
    kycProfileId: row.kycProfileId,
    ownerType: API_OWNER[row.ownerType],
    ownerId: row.ownerId,
    ownerLabel: ownerLabel(row, owners, audience),
    category: row.category,
    replacesDocumentId: row.replacesDocumentId,
    reason: row.reason,
    status: row.status,
    rejectionReason: row.status === "open" ? row.rejectionReason : null,
    submittedDocumentId: row.submittedDocumentId,
    createdAt: row.createdAt,
    submittedAt: row.submittedAt,
    fulfilledAt: row.fulfilledAt,
    cancelledAt: row.cancelledAt,
  };
}

async function adminShapes(db: Prisma.TransactionClient | typeof prisma, rows: KycDocumentRequest[], owners: CaseOwners) {
  const actors = await resolveActors(db, rows.map((r) => r.requestedBy));
  return rows.map((r) => ({ ...investorShape(r, owners, "admin"), requestedBy: actorOf(r.requestedBy, actors)! }));
}

async function loadCaseOwners(db: Prisma.TransactionClient | typeof prisma, kycId: string): Promise<CaseOwners> {
  const profile = await db.kycProfile.findUnique({ where: { id: kycId }, select: { fullLegalName: true, ...CASE_OWNERS_INCLUDE } });
  if (!profile) throw new NotFoundError("KYC case");
  return caseOwnersOf(profile);
}

// --- Admin ---

export async function createDocumentRequest(kycId: string, actor: DocumentRequestActor, input: CreateDocumentRequestInput, ctx: AuditContext) {
  assertCompliance(actor);
  const actorId = actor.id;
  const notificationIds: string[] = [];
  const request = await prisma.$transaction(async (tx) => {
    const kyc = await lockKycCase(tx, kycId);
    if (kyc.status !== "approved") {
      throw new AppError(409, "KYC_CASE_NOT_APPROVED", "A document can be requested only on an approved KYC case. While a case is in review, ask for more information instead.");
    }
    const owners = await loadCaseOwners(tx, kycId);
    const owner = resolveOwner(input, owners);

    if (input.replacesDocumentId) {
      await tx.$queryRaw`SELECT id FROM kyc_documents WHERE id = ${input.replacesDocumentId}::uuid AND kyc_profile_id = ${kycId}::uuid FOR UPDATE`;
      const replaced = await tx.kycDocument.findFirst({ where: { id: input.replacesDocumentId, kycProfileId: kycId } });
      if (!replaced) throw new NotFoundError("Document");
      const sameOwner = replaced.ownerType === owner.ownerType && (owner.ownerType === KycDocOwnerType.applicant || replaced.ownerId === owner.ownerId);
      if (!sameOwner || replaced.category !== input.category) {
        throw new AppError(422, "REPLACED_DOCUMENT_MISMATCH", "The document being replaced must belong to the same person and be in the same category as the one requested.");
      }
      if (replaced.supersededById) throw new ConflictError("This document has already been replaced by a newer one.");
      const live = await tx.kycDocumentRequest.findFirst({ where: { replacesDocumentId: replaced.id, status: { in: ["open", "submitted"] } }, select: { id: true } });
      if (live) throw new ConflictError("A request to replace this document is already open.");
    }

    const row = await tx.kycDocumentRequest.create({
      data: {
        kycProfileId: kycId,
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        category: input.category,
        replacesDocumentId: input.replacesDocumentId ?? null,
        reason: input.reason,
        requestedBy: actorId,
        createdAt: new Date(),
      },
    });
    // Ids and kinds only: the reason is the investor's to read in the portal, not the audit log's.
    await auditLog(tx, {
      actor: actorId,
      action: "kyc_document_requested",
      entity: "kyc_document_request",
      entityId: row.id,
      details: { kycProfileId: kycId, ownerType: row.ownerType, ownerId: row.ownerId, category: row.category, replacesDocumentId: row.replacesDocumentId },
      ip: ctx.ip,
    });
    notificationIds.push(...(await notify(tx, { type: "kyc.document_requested", userId: kyc.investor.userId, payload: { kycId } })).notificationIds);
    return (await adminShapes(tx, [row], owners))[0];
  });
  await enqueueDispatch(notificationIds);
  return { request };
}

export async function listCaseDocumentRequests(kycId: string) {
  const owners = await loadCaseOwners(prisma, kycId);
  const rows = await prisma.kycDocumentRequest.findMany({ where: { kycProfileId: kycId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  return { requests: await adminShapes(prisma, rows, owners) };
}

/** Locks one request of the case (after the case); 404 when it is not this case's. */
async function lockRequest(tx: Prisma.TransactionClient, kycId: string, requestId: string): Promise<KycDocumentRequest> {
  await tx.$queryRaw`SELECT id FROM kyc_document_requests WHERE id = ${requestId}::uuid AND kyc_profile_id = ${kycId}::uuid FOR UPDATE`;
  const row = await tx.kycDocumentRequest.findFirst({ where: { id: requestId, kycProfileId: kycId } });
  if (!row) throw new NotFoundError("Document request");
  return row;
}

export async function cancelDocumentRequest(kycId: string, requestId: string, actor: DocumentRequestActor, input: CancelDocumentRequestInput, ctx: AuditContext) {
  assertCompliance(actor);
  const actorId = actor.id;
  const request = await prisma.$transaction(async (tx) => {
    await lockKycCase(tx, kycId);
    const current = await lockRequest(tx, kycId, requestId);
    if (current.status !== "open" && current.status !== "submitted") {
      throw new AppError(409, "DOCUMENT_REQUEST_NOT_OPEN", "This request is already fulfilled or cancelled.");
    }
    const now = new Date();
    // A document uploaded for it and not yet decided must not wait forever: it is rejected with the request, in this transaction.
    if (current.status === "submitted" && current.submittedDocumentId) {
      const rejected = await tx.kycDocument.updateMany({
        where: { id: current.submittedDocumentId, status: "pending" },
        data: { status: "rejected", rejectionReason: CANCELLED_DOCUMENT_REASON },
      });
      if (rejected.count > 0) {
        await auditLog(tx, {
          actor: actorId,
          action: "document_status_update",
          entity: "kyc_document",
          entityId: current.submittedDocumentId,
          details: { oldStatus: "pending", newStatus: "rejected", documentRequestId: current.id },
          ip: ctx.ip,
        });
      }
    }
    const row = await tx.kycDocumentRequest.update({
      where: { id: current.id },
      data: { status: "cancelled", cancelledAt: now, cancelledBy: actorId, cancelNote: input.note ?? null },
    });
    await auditLog(tx, {
      actor: actorId,
      action: "kyc_document_request_cancelled",
      entity: "kyc_document_request",
      entityId: row.id,
      details: { kycProfileId: kycId, previousStatus: current.status, submittedDocumentId: current.submittedDocumentId },
      ip: ctx.ip,
    });
    return (await adminShapes(tx, [row], await loadCaseOwners(tx, kycId)))[0];
  });
  return { request };
}

/**
 * The document PATCH's side of a request (kyc/adminService.ts's updateDocumentStatus, under the case and document locks): verifying the
 * document a SUBMITTED request names fulfils it and supersedes the document it replaces; rejecting it reopens the request with the reason and
 * tells the investor. A document that already fulfilled a request can't be rejected (its predecessor stays superseded): 409. Returns the
 * notifications to dispatch after commit.
 */
export async function applyDocumentDecisionInTx(
  tx: Prisma.TransactionClient,
  args: { kycId: string; investorUserId: string; documentId: string; decision: "verified" | "rejected"; rejectionReason?: string; actorId: string; ip?: string },
): Promise<string[]> {
  const found = await tx.kycDocumentRequest.findUnique({ where: { submittedDocumentId: args.documentId }, select: { id: true } });
  if (!found) return [];
  const current = await lockRequest(tx, args.kycId, found.id);

  if (current.status === "fulfilled" && args.decision === "rejected") {
    throw new ConflictError("This document replaced an earlier one through a document request, so it can't be rejected now. Request a new document instead.");
  }
  if (current.status !== "submitted") return [];

  const now = new Date();
  if (args.decision === "verified") {
    if (current.replacesDocumentId) {
      await tx.$queryRaw`SELECT id FROM kyc_documents WHERE id = ${current.replacesDocumentId}::uuid FOR UPDATE`;
      await tx.kycDocument.updateMany({ where: { id: current.replacesDocumentId, supersededById: null }, data: { supersededById: args.documentId } });
    }
    await tx.kycDocumentRequest.update({ where: { id: current.id }, data: { status: "fulfilled", fulfilledAt: now } });
    await auditLog(tx, {
      actor: args.actorId,
      action: "kyc_document_request_fulfilled",
      entity: "kyc_document_request",
      entityId: current.id,
      details: { kycProfileId: args.kycId, documentId: args.documentId, replacesDocumentId: current.replacesDocumentId },
      ip: args.ip,
    });
    return [];
  }

  await tx.kycDocumentRequest.update({
    where: { id: current.id },
    data: { status: "open", rejectionReason: args.rejectionReason ?? null, submittedDocumentId: null, submittedAt: null },
  });
  await auditLog(tx, {
    actor: args.actorId,
    action: "kyc_document_request_rejected",
    entity: "kyc_document_request",
    entityId: current.id,
    details: { kycProfileId: args.kycId, documentId: args.documentId },
    ip: args.ip,
  });
  return (await notify(tx, { type: "kyc.document_request_rejected", userId: args.investorUserId, payload: { kycId: args.kycId } })).notificationIds;
}

// --- Investor ---

export async function listMyDocumentRequests(userId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await prisma.kycProfile.findUnique({
    where: { investorId: investor.id },
    select: { fullLegalName: true, ...CASE_OWNERS_INCLUDE, documentRequests: { orderBy: [{ createdAt: "desc" }, { id: "desc" }] } },
  });
  if (!profile) return { requests: [] };
  const owners = caseOwnersOf(profile);
  const live = (r: KycDocumentRequest) => r.status === "open" || r.status === "submitted";
  // Open and submitted first, each group newest first (the query's order, kept by a stable sort).
  const rows = [...profile.documentRequests].sort((a, b) => Number(live(b)) - Number(live(a)));
  return { requests: rows.map((r) => investorShape(r, owners)) };
}

/** An open request an upload answers, with the owner the document is stored under (applicant = the investor's id). */
export interface RequestedUpload {
  request: KycDocumentRequest;
  ownerType: KycDocOwnerType;
  ownerId: string;
}

export const REQUEST_NOT_OPEN_MESSAGE =
  "This request for a document is no longer open, so the document can't be added here. Please check your KYC page for what is still needed.";

/**
 * The open request an upload names, on the investor's own case, for the same category; else 409 KYC_DOCUMENTS_LOCKED (a foreign or unknown
 * id answers the same). The OWNER comes from the request (what compliance asked for), never from the client, so the client needn't know
 * whether a person is stored as a UBO or a beneficial owner. `lock` takes it FOR UPDATE (the registering transaction, after the case's
 * FOR SHARE).
 */
export async function findOpenRequestForUpload(
  db: Prisma.TransactionClient | typeof prisma,
  kycProfileId: string,
  investorId: string,
  requestId: string,
  category: KycDocCategory,
  lock = false,
): Promise<RequestedUpload> {
  if (lock) await (db as Prisma.TransactionClient).$queryRaw`SELECT id FROM kyc_document_requests WHERE id = ${requestId}::uuid AND kyc_profile_id = ${kycProfileId}::uuid FOR UPDATE`;
  const row = await db.kycDocumentRequest.findFirst({ where: { id: requestId, kycProfileId } });
  if (!row || row.status !== "open" || row.category !== category) throw new AppError(409, "KYC_DOCUMENTS_LOCKED", REQUEST_NOT_OPEN_MESSAGE);
  if (row.ownerType === KycDocOwnerType.applicant) return { request: row, ownerType: row.ownerType, ownerId: investorId };
  if (!row.ownerId) throw new AppError(409, "KYC_DOCUMENTS_LOCKED", REQUEST_NOT_OPEN_MESSAGE);
  return { request: row, ownerType: row.ownerType, ownerId: row.ownerId };
}

/** In the registering transaction, after the document row: the request is submitted and compliance is told. Returns the notifications. */
export async function markRequestSubmittedInTx(tx: Prisma.TransactionClient, request: KycDocumentRequest, documentId: string): Promise<string[]> {
  await tx.kycDocumentRequest.update({
    where: { id: request.id },
    data: { status: "submitted", submittedDocumentId: documentId, submittedAt: new Date(), rejectionReason: null },
  });
  const told = await notifyMany(tx, {
    type: "kyc.document_request_submitted",
    userIds: await getUserIdsWithRoles([...COMPLIANCE_ROLES], tx),
    payload: { kycId: request.kycProfileId },
  });
  return told.notificationIds;
}
