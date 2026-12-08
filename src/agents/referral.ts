import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { AGENT_REFERRAL_APPROVER_ROLES, AGENT_REFERRAL_RAISER_ROLES } from "../config/constants";
import { ConflictError, NotFoundError, AppError } from "../errors/AppError";
import { consentFileAlreadyUsed, verifyConsentDocument } from "./consentDocument";
import { enqueueDispatch } from "../notifications/service";
import { registerApprovalAction, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry, NULL_APPROVAL_SUBJECT } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { approvalDeciderActor } from "../investments/events";
import { isoDay, parseDay, todayUtc } from "../commissions/dates";
import { applyDueLinksInTx, applyLinkInTx, canTakeNewInvestors } from "./referralLinks";
import type { RequestLinkInput } from "./adminSchema";

/**
 * Linking an investor to an agent, or moving them to another (`agent_referral:relink`, maker-checker). An admin records the investor's CONSENT
 * (how it was given, when, an optional note and an optional document - the investor does not confirm in the portal for now), the REASON and the EFFECTIVE date; a second
 * admin approves (the super admin alone, directly, with the step-up code only if the action moved money, which it does not). Approval makes the
 * link effective on its date: investments committed from then on follow it. Commission already earned never moves: it follows the agent frozen
 * on each investment at commit. The agent must be able to take on investors (active, not lapsed) when the request is raised and again when it
 * is approved. A rejection settles lazily (the approvals framework has no hook for it).
 */

type Tx = Prisma.TransactionClient;

async function lockInvestor(tx: Tx, investorId: string) {
  await tx.$queryRaw`SELECT id FROM investor_profiles WHERE id = ${investorId}::uuid FOR UPDATE`;
}

/** A link whose request was rejected is marked rejected here, before anything reads or raises links. Idempotent. */
export async function settleRejectedLinks(): Promise<void> {
  const rejected = await prisma.$queryRaw<{ id: string }[]>`
    SELECT l.id FROM agent_referral_links l
    WHERE l.status = 'pending_approval'
      AND EXISTS (SELECT 1 FROM approval_requests a WHERE a.id = l.approval_request_id AND a.status = 'rejected')`;
  for (const { id } of rejected) {
    await prisma.$transaction(async (tx) => {
      const moved = await tx.agentReferralLink.updateMany({ where: { id, status: "pending_approval" }, data: { status: "rejected", decidedAt: new Date() } });
      if (moved.count > 0) await auditLog(tx, { actor: null, action: "agent_referral_rejected", entity: "agent_referral_link", entityId: id });
    });
  }
}

export async function requestAgentLink(actor: { id: string; roles: string[] }, input: RequestLinkInput, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  await settleRejectedLinks();
  const effectiveFrom = parseDay(input.effectiveFrom);
  const consentRecordedOn = parseDay(input.consentRecordedOn);
  const today = todayUtc();
  if (effectiveFrom.getTime() < today.getTime()) throw new AppError(422, "EFFECTIVE_DATE_IN_PAST", "The effective date cannot be in the past: commission already earned never moves, and investments committed before it keep their agent.");
  if (consentRecordedOn.getTime() > today.getTime()) throw new AppError(422, "CONSENT_DATE_IN_FUTURE", "The date the investor gave their consent cannot be in the future.");

  // The consent document, if one was sent, is checked and read back from storage before anything is written; one that fails the checks is deleted.
  const document = input.consentDocument ? await verifyConsentDocument(actor.id, input.consentDocument) : null;

  const { linkId, notificationIds, afterCommit, dto } = await prisma
    .$transaction(async (tx) => {
    const investor = await tx.investorProfile.findUnique({ where: { id: input.investorId }, include: { user: { select: { status: true } } } });
    if (!investor) throw new NotFoundError("Investor");
    if (investor.user.status === "closed") throw new ConflictError("This investor's account is closed, so it cannot be linked to an agent.");
    const agent = await tx.agentProfile.findUnique({ where: { id: input.agentId }, include: { user: { select: { status: true } } } });
    if (!agent) throw new NotFoundError("Agent");
    if (!canTakeNewInvestors(agent)) throw new ConflictError("This agent cannot take on investors right now: their account is deactivated or lapsed.");

    await lockInvestor(tx, input.investorId);
    if (investor.referredByAgentId === agent.id) throw new ConflictError("This investor is already linked to this agent.");
    if (await tx.agentReferralLink.findFirst({ where: { investorId: input.investorId, status: "pending_approval" }, select: { id: true } })) {
      throw new ConflictError("A change of agent for this investor is already waiting for approval. Withdraw it or wait for its decision.");
    }

    const linkId = randomUUID();
    const requestId = randomUUID();
    const now = new Date();
    await tx.agentReferralLink.create({
      data: {
        id: linkId,
        investorId: input.investorId,
        agentId: agent.id,
        previousAgentId: investor.referredByAgentId,
        source: investor.referredByAgentId ? "admin_relink" : "admin_assignment",
        status: "pending_approval",
        effectiveFrom,
        reason: input.reason,
        consentGiven: true,
        consentMethod: input.consentMethod,
        consentRecordedOn,
        consentNote: input.consentNote ?? null,
        consentDocumentKey: document?.key ?? null,
        consentDocumentName: document?.name ?? null,
        consentDocumentType: document?.contentType ?? null,
        consentDocumentSize: document?.sizeBytes ?? null,
        requestedBy: actor.id,
        approvalRequestId: requestId,
        createdAt: now,
      },
    });
    const raised = await raiseApprovalRequestInTx(
      tx,
      actor.id,
      actor.roles,
      {
        entityType: "agent_referral",
        action: "relink",
        entityId: linkId,
        requestId,
        remarks: input.reason,
        payload: { linkId, investorId: input.investorId, agentId: agent.id, previousAgentId: investor.referredByAgentId, effectiveFrom: input.effectiveFrom },
      },
      meta,
    );
    await auditLog(tx, { actor: actor.id, action: "agent_referral_requested", entity: "agent_referral_link", entityId: linkId, details: { requestId, investorId: input.investorId, agentId: agent.id, previousAgentId: investor.referredByAgentId, effectiveFrom: input.effectiveFrom, consentMethod: input.consentMethod, consentRecordedOn: input.consentRecordedOn, consentDocument: Boolean(document) }, ip: meta.ip ?? undefined });
    return { linkId, ...raised };
    })
    .catch((err) => {
      // Two requests naming the same stored file at the same moment: the unique index lets one win. (One open request per investor is checked under the investor's lock.)
      if (document && err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw consentFileAlreadyUsed();
      throw err;
    });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { linkId, approvalRequest: { id: dto.id, status: dto.status, directBySuperAdmin: dto.directBySuperAdmin } };
}

async function executeRelink(tx: Tx, ctx: ApprovalExecutionContext) {
  await tx.$queryRaw`SELECT id FROM agent_referral_links WHERE id = ${ctx.entityId}::uuid FOR UPDATE`;
  const link = await tx.agentReferralLink.findUnique({ where: { id: ctx.entityId } });
  if (!link || link.status !== "pending_approval" || link.approvalRequestId !== ctx.requestId) throw new ConflictError("This change of agent is no longer waiting for approval.");
  const agent = await tx.agentProfile.findUniqueOrThrow({ where: { id: link.agentId! }, include: { user: { select: { status: true } } } });
  if (!canTakeNewInvestors(agent)) throw new ConflictError("The agent cannot take on investors any more (deactivated or lapsed), so this link cannot be approved.");
  await lockInvestor(tx, link.investorId);
  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const now = new Date();
  await tx.agentReferralLink.update({ where: { id: link.id }, data: { status: "approved", decidedAt: now } });
  const today = todayUtc();
  if (link.effectiveFrom.getTime() <= today.getTime()) await applyLinkInTx(tx, link);
  await auditLog(tx, { actor: decider.id ?? link.requestedBy, action: "agent_referral_approved", entity: "agent_referral_link", entityId: link.id, details: { requestId: ctx.requestId, investorId: link.investorId, agentId: link.agentId, effectiveFrom: isoDay(link.effectiveFrom), appliedNow: link.effectiveFrom.getTime() <= today.getTime() } });
  return { notificationIds: [] as string[] };
}

async function resolveLinkSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const links = await db.agentReferralLink.findMany({ where: { id: { in: entries.map((e) => e.entityId) } }, include: { investor: { include: { user: { select: { email: true } } } } } });
  const byId = new Map(links.map((l) => [l.id, l]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const l = byId.get(entry.entityId);
    if (!l) continue;
    out.set(entry.key, { ...NULL_APPROVAL_SUBJECT, investorId: l.investorId, investorName: l.investor.fullName, investorEmail: l.investor.user.email, investorRfid: l.investor.investorRfid });
  }
  return out;
}

async function describeLink(entityId: string) {
  const link = await prisma.agentReferralLink.findUnique({ where: { id: entityId }, include: { agent: { include: { user: { select: { displayName: true } } } }, previousAgent: { include: { user: { select: { displayName: true } } } } } });
  if (!link) return null;
  return {
    linkStatus: link.status,
    source: link.source,
    agent: link.agent ? { id: link.agent.id, code: link.agent.agentCode, name: link.agent.user.displayName } : null,
    previousAgent: link.previousAgent ? { id: link.previousAgent.id, code: link.previousAgent.agentCode, name: link.previousAgent.user.displayName } : null,
    effectiveFrom: isoDay(link.effectiveFrom),
    reason: link.reason,
    consent: {
      method: link.consentMethod,
      recordedOn: link.consentRecordedOn ? isoDay(link.consentRecordedOn) : null,
      note: link.consentNote,
      // What the approver may check; only an admin or super admin (who are the approvers) can open it, on GET /admin/agents/links/{linkId}/consent-document.
      document: link.consentDocumentKey ? { fileName: link.consentDocumentName, contentType: link.consentDocumentType, sizeBytes: link.consentDocumentSize } : null,
    },
  };
}

registerApprovalAction({
  entityType: "agent_referral",
  action: "relink",
  movesMoney: false,
  summary: "Links an investor to an agent, or moves them to another agent, from the effective date. Commission already earned never moves; investments committed from that date follow the new agent.",
  raiserRoles: AGENT_REFERRAL_RAISER_ROLES,
  approverRoles: AGENT_REFERRAL_APPROVER_ROLES,
  computeFingerprint: async (tx, entityId) => {
    const link = await tx.agentReferralLink.findUnique({ where: { id: entityId } });
    if (!link) return "missing";
    const investor = await tx.investorProfile.findUnique({ where: { id: link.investorId }, select: { referredByAgentId: true } });
    return `${link.status}:${link.agentId}:${isoDay(link.effectiveFrom)}:${investor?.referredByAgentId ?? "none"}`;
  },
  describe: (entityId) => describeLink(entityId),
  resolveSubjects: resolveLinkSubjects,
  execute: executeRelink,
  onWithdrawn: async (tx, ctx) => {
    const moved = await tx.agentReferralLink.updateMany({ where: { id: ctx.entityId, status: "pending_approval", approvalRequestId: ctx.requestId }, data: { status: "withdrawn", decidedAt: new Date() } });
    if (moved.count > 0) await auditLog(tx, { actor: ctx.withdrawnBy, action: "agent_referral_withdrawn", entity: "agent_referral_link", entityId: ctx.entityId, details: { requestId: ctx.requestId } });
  },
});

/** The daily pass: applies every approved link whose effective date has come. Returns how many investors changed agent. */
export async function applyDueReferralLinks(): Promise<number> {
  const today = todayUtc();
  const due = await prisma.agentReferralLink.findMany({ where: { status: "approved", appliedAt: null, effectiveFrom: { lte: today } }, select: { investorId: true }, distinct: ["investorId"] });
  let applied = 0;
  for (const { investorId } of due) {
    await prisma.$transaction((tx) => applyDueLinksInTx(tx, investorId, today));
    applied += 1;
  }
  return applied;
}
