import { createHash, randomUUID } from "crypto";
import { Prisma, RiskLevel } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { ConflictError, ValidationError } from "../errors/AppError";
import { notify } from "../notifications/service";
import { COMPLIANCE_ROLES } from "../config/constants";
import { NULL_APPROVAL_SUBJECT, registerApprovalAction, type ApprovalDb, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { raiseApprovalRequestInTx, type RequestMeta } from "../approvals/service";
import { HIGH_RISK_APPROVAL, lockKycCase } from "./caseLock";
import { getApprovalBlockers } from "./screening";
import { recomputeSuggestedRiskLevel } from "./risk";

/**
 * Approving a KYC case, and the two-person approval of a High-risk one (`kyc:approve_high_risk`).
 *
 * A case whose effective risk level is High (a declared PEP, or a confirmed match now or ever: kyc/risk.ts) needs two different people from
 * COMPLIANCE_ROLES. The first approves (kyc/adminService.ts's recordDecision): the case goes to `awaiting_second_approval` (the investor still
 * reads under_review) and this request is raised with what they wrote. A different person confirms it in the Approval Center (or on the case
 * page, through the same approve route); the first approver never can (the framework's maker rule). Confirming re-runs the safety net and
 * approves the case exactly as a one-person approval does (`finalizeApprovalInTx`). Rejecting or withdrawing it, and any change to the case
 * while it waits (a screening, a risk override, a document decision, a re-screen flag, a reject or more-information decision), take the case
 * back to under_review. The super admin may approve a High-risk case alone, with a fresh authenticator code (`superAdminStepUp`); their raise
 * runs at once, and the review records no confirmer.
 */

interface HighRiskPayload {
  firstApproverId: string;
  notes: string;
  highRiskJustification: string;
}

function readPayload(payload: unknown): HighRiskPayload {
  const p = payload as Partial<HighRiskPayload> | null;
  if (!p || typeof p.firstApproverId !== "string" || typeof p.notes !== "string" || typeof p.highRiskJustification !== "string") {
    throw new ConflictError("This approval request is missing what the first approver wrote, so it cannot be confirmed.");
  }
  return p as HighRiskPayload;
}

/**
 * The approve branch of a KYC decision, shared by a one-person approval and the confirmation of a two-person one: the review (with its
 * confirmer, if any), the case, the investor's status, the user's account, documents nobody verified, the audit entry and the investor's
 * notice. Runs under the case lock. Returns the notification ids to dispatch after commit.
 */
export async function finalizeApprovalInTx(
  tx: Prisma.TransactionClient,
  kyc: { id: string; investorId: string; investor: { userId: string } },
  input: {
    reviewerId: string;
    notes: string;
    highRiskJustification: string | null;
    approvalRequestId?: string | null;
    confirmedBy?: string | null;
    ip?: string | null;
  },
): Promise<string[]> {
  const now = new Date();
  await tx.kycReview.create({
    data: {
      kycProfileId: kyc.id,
      reviewer: input.reviewerId,
      decision: "approve",
      notes: input.notes,
      // Only ever stored for an approve decision — never investor-facing (kycReviewInvestorEntity never includes it).
      highRiskJustification: input.highRiskJustification,
      approvalRequestId: input.approvalRequestId ?? null,
      confirmedBy: input.confirmedBy ?? null,
      confirmedAt: input.confirmedBy ? now : null,
      createdAt: now,
    },
  });
  await tx.kycProfile.update({
    where: { id: kyc.id },
    data: {
      status: "approved",
      approvedAt: now,
      lastReviewedAt: now,
      reviewedBy: input.confirmedBy ?? input.reviewerId,
      notes: input.notes,
      pendingApprovalRequestId: null,
      updatedAt: now,
    },
  });
  await tx.investorProfile.update({ where: { id: kyc.investorId }, data: { kycStatus: "approved", updatedAt: now } });
  await tx.user.update({ where: { id: kyc.investor.userId }, data: { status: "active", updatedAt: now } });
  // Auto-verify any documents nobody individually verified — an approved case should never leave documents stuck at "pending". Already-
  // rejected documents are deliberately left untouched (not silently "fixed" by an approval).
  await tx.kycDocument.updateMany({ where: { kycProfileId: kyc.id, status: "pending" }, data: { status: "verified", verifiedAt: now } });

  await auditLog(tx, {
    actor: input.confirmedBy ?? input.reviewerId,
    action: "kyc_decision",
    entity: "kyc_profile",
    entityId: kyc.id,
    details: {
      decision: "approve",
      notes: input.notes,
      flaggedDocumentIds: [],
      ...(input.approvalRequestId ? { approvalRequestId: input.approvalRequestId, firstApproverId: input.reviewerId, confirmedById: input.confirmedBy ?? null } : {}),
    },
    ip: input.ip ?? undefined,
  });

  // Never carries the notes or any other case data (notifications/templates.ts).
  const { notificationIds } = await notify(tx, { type: "kyc.approved", userId: kyc.investor.userId, payload: { kycId: kyc.id } });
  return notificationIds;
}

/**
 * The first approval of a High-risk case, under the case lock: the case waits for a second person and the request is raised in the same
 * transaction (for the super admin it runs at once). Returns the framework's result: the request, notifications and after-commit work.
 */
export async function raiseHighRiskApprovalInTx(
  tx: Prisma.TransactionClient,
  kyc: { id: string },
  maker: { id: string; roles: string[] },
  input: { notes: string; highRiskJustification: string },
  meta: RequestMeta,
) {
  const requestId = randomUUID();
  const now = new Date();
  // The FK to the request is deferred: the case names it now, the request row is written by the raise below, both commit together.
  await tx.kycProfile.update({
    where: { id: kyc.id },
    data: { status: "awaiting_second_approval", pendingApprovalRequestId: requestId, lastReviewedAt: now, updatedAt: now },
  });
  await auditLog(tx, {
    actor: maker.id,
    action: "kyc_high_risk_approval_raised",
    entity: "kyc_profile",
    entityId: kyc.id,
    details: { requestId },
    ip: meta.ip ?? undefined,
  });
  const payload: HighRiskPayload = { firstApproverId: maker.id, notes: input.notes, highRiskJustification: input.highRiskJustification };
  return raiseApprovalRequestInTx(tx, maker.id, maker.roles, { ...HIGH_RISK_APPROVAL, entityId: kyc.id, requestId, payload }, meta);
}

/** What the request's approval depends on: the case's status and risk, every screening result, every re-screen flag and every document's state. */
async function fingerprintCase(tx: Prisma.TransactionClient, kycId: string): Promise<string> {
  const kyc = await tx.kycProfile.findUnique({
    where: { id: kycId },
    select: {
      status: true,
      riskLevel: true,
      pendingApprovalRequestId: true,
      screeningResults: { select: { id: true, result: true }, orderBy: { id: "asc" } },
      rescreenFlags: { select: { id: true }, orderBy: { id: "asc" } },
      documents: { select: { id: true, status: true }, orderBy: { id: "asc" } },
    },
  });
  if (!kyc) return "missing";
  return createHash("sha256").update(JSON.stringify(kyc)).digest("hex");
}

async function executeHighRiskApproval(tx: Prisma.TransactionClient, ctx: { requestId: string; entityId: string; payload: unknown }) {
  const payload = readPayload(ctx.payload);
  const kyc = await lockKycCase(tx, ctx.entityId);
  if (kyc.status !== "awaiting_second_approval" || kyc.pendingApprovalRequestId !== ctx.requestId) {
    throw new ConflictError("This KYC case is no longer waiting for this approval.");
  }
  // Judged afresh: the safety net (screening, re-screen flags) and the risk level as they stand now.
  const riskLevel = await recomputeSuggestedRiskLevel(tx, kyc.id).then(async () => (await tx.kycProfile.findUniqueOrThrow({ where: { id: kyc.id } })).riskLevel);
  const blockers = await getApprovalBlockers(kyc.id, tx);
  if (blockers.length > 0) throw new ValidationError({ blockers });
  if (riskLevel !== RiskLevel.high) {
    throw new ConflictError("This case is no longer High risk. Withdraw this request and approve the case on its own.");
  }
  // The decision row is written before execute() runs (approvals/service.ts): its author is who confirmed. The super admin approving alone
  // is both first approver and confirmer, and the review then records no confirmer.
  const decision = await tx.approvalDecision.findFirst({ where: { approvalRequestId: ctx.requestId, decision: "approved" }, orderBy: { createdAt: "desc" } });
  const confirmer = decision?.decidedBy ?? null;
  const notificationIds = await finalizeApprovalInTx(tx, kyc, {
    reviewerId: payload.firstApproverId,
    notes: payload.notes,
    highRiskJustification: payload.highRiskJustification,
    approvalRequestId: ctx.requestId,
    confirmedBy: confirmer && confirmer !== payload.firstApproverId ? confirmer : null,
    ip: decision?.ip ?? null,
  });
  return { notificationIds };
}

/** The request was rejected or withdrawn: the case goes back to under review (nothing else changes; the investor is not told). */
async function settleBackToReview(tx: Prisma.TransactionClient, ctx: { requestId: string; entityId: string }) {
  const kyc = await lockKycCase(tx, ctx.entityId);
  if (kyc.status === "awaiting_second_approval" && kyc.pendingApprovalRequestId === ctx.requestId) {
    await tx.kycProfile.update({ where: { id: kyc.id }, data: { status: "under_review", pendingApprovalRequestId: null, updatedAt: new Date() } });
  }
}

async function resolveKycSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const cases = await db.kycProfile.findMany({
    where: { id: { in: entries.map((e) => e.entityId) } },
    include: { investor: { include: { user: { select: { email: true } } } } },
  });
  const byId = new Map(cases.map((c) => [c.id, c]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const c = byId.get(entry.entityId);
    if (!c) continue;
    out.set(entry.key, { ...NULL_APPROVAL_SUBJECT, investorId: c.investorId, investorName: c.investor.fullName, investorEmail: c.investor.user.email, investorRfid: c.investor.investorRfid });
  }
  return out;
}

async function describeHighRiskApproval(entityId: string, payload: unknown) {
  const kyc = await prisma.kycProfile.findUnique({ where: { id: entityId }, select: { id: true, kycType: true, status: true, riskLevel: true } });
  if (!kyc) return null;
  const p = payload as Partial<HighRiskPayload> | null;
  return {
    kycId: kyc.id,
    kycType: kyc.kycType,
    caseStatus: kyc.status,
    riskLevel: kyc.riskLevel,
    notes: p?.notes ?? null,
    highRiskJustification: p?.highRiskJustification ?? null,
  };
}

registerApprovalAction({
  ...HIGH_RISK_APPROVAL,
  movesMoney: false,
  superAdminStepUp: true,
  summary: "Confirms the approval of a High-risk KYC case: a second compliance person checks the first approver's decision before the investor is approved. It moves no money.",
  raiserRoles: COMPLIANCE_ROLES,
  approverRoles: COMPLIANCE_ROLES,
  raiseNotificationType: "kyc.second_approval_needed",
  computeFingerprint: fingerprintCase,
  describe: (entityId, payload) => describeHighRiskApproval(entityId, payload),
  resolveSubjects: resolveKycSubjects,
  execute: executeHighRiskApproval,
  onWithdrawn: (tx, ctx) => settleBackToReview(tx, ctx),
  onRejected: (tx, ctx) => settleBackToReview(tx, ctx),
});
