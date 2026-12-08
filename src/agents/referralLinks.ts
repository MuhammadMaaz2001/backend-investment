import type { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { notify } from "../notifications/service";

/**
 * Who an investor is linked to (agent_referral_links is the record; investor_profiles.referred_by_agent_id is the cache of the CURRENT
 * link, which is what a commit freezes onto the investment). Kept small and dependency-free: the sign-up and the commit both call it.
 *
 *   - A referral code at sign-up links the new investor at once (`referral_code`, already approved and applied).
 *   - An admin's link or re-link is approved by a second person (agents/referral.ts) and applies on its effective date.
 *   - Commission already earned never moves: it follows the investment's own frozen agent, never this link.
 */

type Tx = Prisma.TransactionClient;
export const todayUtcDate = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");

/** Whether an agent can take on investors right now: an active account that is not lapsed. */
export function canTakeNewInvestors(agent: { lapsedAt: Date | null; user: { status: string } }): boolean {
  return agent.user.status === "active" && agent.lapsedAt === null;
}

/**
 * The agent a referral code names, but only if they can take on investors. A code that names anyone else (an unknown code, a
 * deactivated or lapsed agent) is ignored and says nothing, so a code cannot be used to find out who is an agent or what state they are in.
 */
export async function findLinkableAgentId(code: string): Promise<string | undefined> {
  const agent = await prisma.agentProfile.findUnique({ where: { agentCode: code.trim() }, select: { id: true, lapsedAt: true, user: { select: { status: true } } } });
  return agent && canTakeNewInvestors(agent) ? agent.id : undefined;
}

/**
 * The same rule as findLinkableAgentId, saying why a code cannot be used: for the super admin creating an investor (accounts/service.ts), who is
 * told instead of the code being dropped silently (they can see every agent anyway, so nothing is given away).
 */
export async function checkReferralCodeForLink(tx: Tx, code: string): Promise<{ agentId: string } | { refused: "unknown" | "lapsed" | "inactive" }> {
  const agent = await tx.agentProfile.findUnique({ where: { agentCode: code.trim() }, select: { id: true, lapsedAt: true, user: { select: { status: true } } } });
  if (!agent) return { refused: "unknown" };
  if (canTakeNewInvestors(agent)) return { agentId: agent.id };
  return { refused: agent.user.status !== "active" ? "inactive" : "lapsed" };
}

/** The link a sign-up with a code makes: already approved and in force. Tells the agent in the app. */
export async function recordCodeLinkInTx(tx: Tx, input: { investorId: string; agentId: string; now: Date }): Promise<void> {
  await tx.agentReferralLink.create({
    data: {
      investorId: input.investorId,
      agentId: input.agentId,
      source: "referral_code",
      status: "approved",
      effectiveFrom: todayUtcDate(),
      createdAt: input.now,
      decidedAt: input.now,
      appliedAt: input.now,
    },
  });
  await notifyAgentOfLink(tx, input.agentId);
}

async function notifyAgentOfLink(tx: Tx, agentId: string): Promise<string[]> {
  const agent = await tx.agentProfile.findUnique({ where: { id: agentId }, select: { userId: true } });
  if (!agent) return [];
  return (await notify(tx, { type: "agent.investor_linked", userId: agent.userId, payload: { agentId } })).notificationIds;
}

/**
 * Puts an approved link into force: the previous link (if any) is marked superseded, the investor's current agent becomes the link's,
 * and the new agent is told. The caller holds the investor row lock. Returns notification ids to dispatch after commit.
 */
export async function applyLinkInTx(tx: Tx, link: { id: string; investorId: string; agentId: string | null }): Promise<string[]> {
  const now = new Date();
  await tx.agentReferralLink.updateMany({ where: { investorId: link.investorId, status: "approved", appliedAt: { not: null }, id: { not: link.id } }, data: { status: "superseded" } });
  await tx.agentReferralLink.update({ where: { id: link.id }, data: { appliedAt: now } });
  await tx.investorProfile.update({ where: { id: link.investorId }, data: { referredByAgentId: link.agentId, updatedAt: now } });
  return link.agentId ? notifyAgentOfLink(tx, link.agentId) : [];
}

/** Applies every approved link of this investor whose effective date has come, oldest first (the latest wins). */
export async function applyDueLinksInTx(tx: Tx, investorId: string, today: Date = todayUtcDate()): Promise<string[]> {
  await tx.$queryRaw`SELECT id FROM investor_profiles WHERE id = ${investorId}::uuid FOR UPDATE`;
  const due = await tx.agentReferralLink.findMany({ where: { investorId, status: "approved", appliedAt: null, effectiveFrom: { lte: today } }, orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }] });
  const notificationIds: string[] = [];
  for (const link of due) notificationIds.push(...(await applyLinkInTx(tx, link)));
  return notificationIds;
}

/**
 * The agent a new investment is attributed to, frozen at commit: the investor's current link, after applying any whose effective date
 * has come (so a commit on the day a re-link takes effect already follows it, whether or not the daily job has run).
 */
export async function resolveAgentIdAtCommit(tx: Tx, investorId: string): Promise<string | null> {
  await applyDueLinksInTx(tx, investorId);
  const profile = await tx.investorProfile.findUniqueOrThrow({ where: { id: investorId }, select: { referredByAgentId: true } });
  return profile.referredByAgentId;
}
