import { randomInt } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { AgentLapseReason } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { SIGN_IN_BLOCKED_STATUSES } from "../config/constants";
import { env } from "../config/env";
import { ConflictError, NotFoundError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { sendEmailInBackground } from "../lib/backgroundEmail";
import { normalizeEmail } from "../lib/email";
import { generateOpaqueToken } from "../lib/otp";
import { hashPassword } from "../lib/password";
import { revokeAllFamilies } from "../security/refreshTokens";
import { assignRolesInTx } from "../users/roles";
import { createInvitation, revokeInvitations, sendInvitationEmail } from "../admins/invitations";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { adminEventActor, type InvestmentEventActor } from "../investments/events";
import { isoDay, todayUtc, parseDay } from "../commissions/dates";
import type { InviteAgentInput, LapseAgentInput, ReinstateAgentInput, SetLicenceInput } from "./adminSchema";
import { BRAND } from "../config/brand";

/**
 * The agent account lifecycle, for admin and super admin (agents/adminRoutes.ts). Onboarding (application, review, NDA, licence) happens
 * outside the portal; once an agent is approved an admin creates their account here: a user with the `agent` role, the hash of a random value
 * as password (`password_pending`), a 72-hour single-use set-password link to the AGENT portal, and an agent code (the referral code investors
 * type at sign-up). There is no self-registration; the super admin may instead create the account with a password (accounts/). An agent signs in
 * with a password only: no two-factor sign-in (a secret set up before that rule stays stored and is never asked for). No maker-checker: the
 * actions here move no money. Every action is audited in the transaction that makes it; whatever ends a session bumps users.token_version and revokes the
 * refresh tokens, so it takes effect at once on routes that re-check (middleware/liveAdminGuard.ts).
 *
 * Three independent states: ACTIVE or DEACTIVATED (cannot sign in; commission keeps accruing and payment is held), LAPSED (licence expired,
 * capability target missed, or set by an admin: no new investor linking and no new commission until an admin reinstates; earned commission is
 * never forfeited), and the licence itself.
 */

type Tx = Prisma.TransactionClient;
const isBlocked = (status: string) => SIGN_IN_BLOCKED_STATUSES.includes(status);

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
async function newAgentCode(tx: Tx): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = `BXA-${Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("")}`;
    if (!(await tx.agentProfile.findUnique({ where: { agentCode: code }, select: { id: true } }))) return code;
  }
  throw new Error("Could not make an unused agent code.");
}

/** Locks and loads the agent (by agent profile id) an action is about. 404 for an id that is not an agent. */
async function lockAgent(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${id}::uuid FOR UPDATE`;
  const agent = await tx.agentProfile.findUnique({ where: { id }, include: { user: { select: { id: true, email: true, displayName: true, status: true, passwordPending: true } } } });
  if (!agent) throw new NotFoundError("Agent");
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${agent.userId}::uuid FOR UPDATE`;
  return agent;
}

async function endSessions(userId: string): Promise<void> {
  await revokeAllFamilies(userId);
}

export interface NewAgentAccount {
  email: string;
  name: string;
  /** The stored hash: of the agent's real password, or of a random value nobody knows while `passwordPending`. */
  passwordHash: string;
  passwordPending: boolean;
  emailVerified: boolean;
  licenceNumber?: string;
  licenceAuthority?: string;
  licenceExpiresOn?: string;
}

/** The user (agent role) and the agent profile with a fresh agent code, inside the caller's transaction. The caller has checked the email is free. */
export async function createAgentAccountInTx(tx: Tx, input: NewAgentAccount, now: Date) {
  const user = await tx.user.create({
    data: { email: input.email, password: input.passwordHash, status: "active", emailVerified: input.emailVerified, passwordPending: input.passwordPending, displayName: input.name, createdAt: now, updatedAt: now },
  });
  await assignRolesInTx(tx, user.id, ["agent"]);
  const agent = await tx.agentProfile.create({
    data: {
      userId: user.id,
      agentCode: await newAgentCode(tx),
      createdAt: now,
      updatedAt: now,
      capabilityPeriodStartedOn: todayUtc(),
      licenceNumber: input.licenceNumber ?? null,
      licenceAuthority: input.licenceAuthority ?? null,
      licenceExpiresOn: input.licenceExpiresOn ? parseDay(input.licenceExpiresOn) : null,
    },
  });
  return { user, agent };
}

export async function inviteAgent(actorId: string, input: InviteAgentInput, ip: string | undefined) {
  const email = normalizeEmail(input.email);
  const unusablePassword = await hashPassword(generateOpaqueToken(32));
  const now = new Date();
  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) throw new ConflictError("An account with this email address already exists.");
      const { user, agent } = await createAgentAccountInTx(tx, { ...input, email, passwordHash: unusablePassword, passwordPending: true, emailVerified: false }, now);
      const invitation = await createInvitation(tx, user.id, actorId, now);
      await auditLog(tx, { actor: actorId, action: "agent_invited", entity: "agent", entityId: agent.id, details: { userId: user.id, linkExpiresAt: invitation.expiresAt.toISOString(), licenceExpiresOn: input.licenceExpiresOn ?? null }, ip });
      return { user, agent, invitation };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("An account with this email address already exists.");
    throw err;
  }
  sendInvitationEmail(created.user, ["agent"], created.invitation.token, false, "agent");
  return created.agent.id;
}

/** A fresh link for an agent who has not set a password yet; the old link stops working at once. */
export async function reinviteAgent(actorId: string, id: string, ip: string | undefined) {
  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const agent = await lockAgent(tx, id);
    if (isBlocked(agent.user.status)) throw new ConflictError("This agent is deactivated. Reactivate them first.");
    if (!agent.user.passwordPending) throw new ConflictError("This agent has already set a password, so there is nothing to resend.");
    const invitation = await createInvitation(tx, agent.userId, actorId, now);
    await auditLog(tx, { actor: actorId, action: "agent_reinvited", entity: "agent", entityId: id, details: { linkExpiresAt: invitation.expiresAt.toISOString() }, ip });
    return { user: agent.user, invitation };
  });
  sendInvitationEmail(result.user, ["agent"], result.invitation.token, true, "agent");
}

/** Deactivates the agent: no sign-in, no refresh, no password reset; sessions end now. Commission keeps accruing and payment is held. */
export async function deactivateAgent(actorId: string, id: string, ip: string | undefined) {
  const changed = await prisma.$transaction(async (tx) => {
    const agent = await lockAgent(tx, id);
    if (isBlocked(agent.user.status)) return null;
    const now = new Date();
    await tx.user.update({ where: { id: agent.userId }, data: { status: "inactive", tokenVersion: { increment: 1 }, updatedAt: now } });
    await revokeInvitations(tx, agent.userId, now);
    await auditLog(tx, { actor: actorId, action: "agent_deactivated", entity: "agent", entityId: id, ip });
    return agent.user;
  });
  if (changed) {
    await endSessions(changed.id);
    sendEmailInBackground(changed.id, changed.email, `Your ${BRAND.name} agent account was deactivated`, `Your ${BRAND.name} agent account has been deactivated and you have been signed out everywhere. Commission you have earned is kept and will be paid once the account is active again. If you think this is a mistake, contact ${env.SUPPORT_EMAIL}.`, "[agents] deactivation email failed to send");
  }
}

export async function reactivateAgent(actorId: string, id: string, ip: string | undefined) {
  const changed = await prisma.$transaction(async (tx) => {
    const agent = await lockAgent(tx, id);
    if (!isBlocked(agent.user.status)) return null;
    await tx.user.update({ where: { id: agent.userId }, data: { status: "active", updatedAt: new Date() } });
    await auditLog(tx, { actor: actorId, action: "agent_reactivated", entity: "agent", entityId: id, ip });
    return agent.user;
  });
  if (changed) {
    sendEmailInBackground(changed.id, changed.email, `Your ${BRAND.name} agent account was reactivated`, `Your ${BRAND.name} agent account has been reactivated. ${changed.passwordPending ? "You have not set a password yet; ask your administrator to send you a new invitation." : "You can sign in again."}`, "[agents] reactivation email failed to send");
  }
}

// ---------------------------------------------------------------- licence

/** Records the agent's licence (an admin does this when they renew it). Moving the expiry later re-arms the expiry alert. */
export async function setLicence(actorId: string, id: string, input: SetLicenceInput, ip: string | undefined) {
  await prisma.$transaction(async (tx) => {
    const agent = await lockAgent(tx, id);
    const next = {
      licenceNumber: "licenceNumber" in input ? (input.licenceNumber ?? null) : agent.licenceNumber,
      licenceAuthority: "licenceAuthority" in input ? (input.licenceAuthority ?? null) : agent.licenceAuthority,
      licenceExpiresOn: "licenceExpiresOn" in input ? (input.licenceExpiresOn ? parseDay(input.licenceExpiresOn) : null) : agent.licenceExpiresOn,
    };
    const moved = next.licenceExpiresOn?.getTime() !== agent.licenceExpiresOn?.getTime();
    await tx.agentProfile.update({ where: { id }, data: { ...next, ...(moved ? { licenceAlertedAt: null } : {}), updatedAt: new Date() } });
    await auditLog(tx, {
      actor: actorId,
      action: "agent_licence_updated",
      entity: "agent",
      entityId: id,
      details: { expiresFrom: agent.licenceExpiresOn ? isoDay(agent.licenceExpiresOn) : null, expiresTo: next.licenceExpiresOn ? isoDay(next.licenceExpiresOn) : null, numberChanged: next.licenceNumber !== agent.licenceNumber, authorityChanged: next.licenceAuthority !== agent.licenceAuthority },
      ip,
    });
  });
}

// ---------------------------------------------------------------- lapse and reinstatement

/**
 * Lapses an agent inside a transaction the caller owns (the daily pass lapses for an expired licence or a missed target; an admin lapses by hand).
 * One history row; the agent and every admin are told. Does nothing for an agent who is already lapsed. Returns notification ids to dispatch.
 */
export async function lapseAgentInTx(tx: Tx, agentId: string, input: { reason: AgentLapseReason; note: string | null; actor: InvestmentEventActor; ip?: string }): Promise<{ lapsed: boolean; notificationIds: string[]; lapseEventId: string | null }> {
  const agent = await tx.agentProfile.findUniqueOrThrow({ where: { id: agentId }, select: { lapsedAt: true, userId: true } });
  if (agent.lapsedAt) return { lapsed: false, notificationIds: [], lapseEventId: null };
  const now = new Date();
  await tx.agentProfile.update({ where: { id: agentId }, data: { lapsedAt: now, lapseReason: input.reason, lapseNote: input.note, lapsedBy: input.actor.kind === "admin" ? input.actor.id : null, updatedAt: now } });
  const event = await tx.agentLapseEvent.create({ data: { agentId, type: "lapsed", reason: input.reason, note: input.note, actorId: input.actor.id, actorKind: input.actor.kind, createdAt: now } });
  await auditLog(tx, { actor: input.actor.id, action: "agent_lapsed", entity: "agent", entityId: agentId, details: { reason: input.reason }, ip: input.ip });
  await notify(tx, { type: "agent.lapsed", userId: agent.userId, payload: { agentId } });
  const admins = await getUserIdsWithRoles(["admin", "super_admin"], tx);
  const notificationIds = (await notifyMany(tx, { type: "agents.agent_lapsed", userIds: admins, payload: { agentId } })).notificationIds;
  return { lapsed: true, notificationIds, lapseEventId: event.id };
}

export async function lapseAgent(actorId: string, id: string, input: LapseAgentInput, ip: string | undefined) {
  const result = await prisma.$transaction(async (tx) => {
    await lockAgent(tx, id);
    const done = await lapseAgentInTx(tx, id, { reason: "admin_set", note: input.note, actor: adminEventActor(actorId), ip });
    if (!done.lapsed) throw new ConflictError("This agent is already lapsed.");
    return done;
  });
  await enqueueDispatch(result.notificationIds);
}

export async function reinstateAgent(actorId: string, id: string, input: ReinstateAgentInput, ip: string | undefined) {
  const notificationIds = await prisma.$transaction(async (tx) => {
    const agent = await lockAgent(tx, id);
    if (!agent.lapsedAt) throw new ConflictError("This agent is not lapsed.");
    // A licence that has run out is renewed first, or the next daily pass would lapse them again.
    if (agent.lapseReason === "licence_expired" && (!agent.licenceExpiresOn || agent.licenceExpiresOn.getTime() < todayUtc().getTime())) {
      throw new ConflictError("This agent was lapsed because their licence expired. Record the renewed licence first, then reinstate them.");
    }
    const now = new Date();
    await tx.agentProfile.update({ where: { id }, data: { lapsedAt: null, lapseReason: null, lapseNote: null, lapsedBy: null, capabilityPeriodStartedOn: agent.lapseReason === "capability_target_missed" ? todayUtc() : agent.capabilityPeriodStartedOn, updatedAt: now } });
    await tx.agentLapseEvent.create({ data: { agentId: id, type: "reinstated", reason: null, note: input.note, actorId, actorKind: "admin", createdAt: now } });
    await auditLog(tx, { actor: actorId, action: "agent_reinstated", entity: "agent", entityId: id, details: { wasLapsedFor: agent.lapseReason }, ip });
    return (await notify(tx, { type: "agent.reinstated", userId: agent.userId, payload: { agentId: id } })).notificationIds;
  });
  await enqueueDispatch(notificationIds);
}

