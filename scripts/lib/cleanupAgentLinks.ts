import type { Prisma } from "../../src/generated/prisma/client";
import { cancelPendingRequestsInTx } from "../../src/approvals/service";

type Tx = Prisma.TransactionClient;

/**
 * Part of scripts/cleanup-test-accounts.ts (local dev database only; the script's own guard refuses anything else).
 *
 * An investor registered with an agent's referral code has an agent_referral_links row naming their investor profile (no ON DELETE action, so it
 * restricts), and an admin's link or re-link adds more, some perhaps still waiting for approval. Those are removable with the account. Commission
 * is not: commissions are frozen and assessments append-only (both name the investor profile), and a commission payment is money that was, or is
 * being, paid to an agent - an account with any of them is refused.
 */

/** The commission records of one investor: each kind that is non-zero blocks the deletion. */
export async function agentCommissionRecordsFor(tx: Tx, investorId: string) {
  return {
    commissions: await tx.commission.count({ where: { investorId } }),
    commissionAssessments: await tx.commissionAssessment.count({ where: { investorId } }),
    commissionPayments: await tx.commissionPayment.count({ where: { commissions: { some: { investorId } } } }),
  };
}

/** Why an account with commission records is refused, naming each kind found; null when there are none. */
export function agentCommissionRefusal(email: string, found: Awaited<ReturnType<typeof agentCommissionRecordsFor>>): string | null {
  const blocking = Object.entries(found).filter(([, n]) => n > 0);
  if (blocking.length === 0) return null;
  return `${email} has agent commission records (${blocking.map(([k, n]) => `${k}: ${n}`).join(", ")}): commission is money history and is never deleted, so nothing was deleted.`;
}

/**
 * Deletes every referral link naming the investor - the sign-up link, admin links and re-links, whatever their status. A link still waiting for
 * approval has its approval request withdrawn first, by the system and audited (approvals/service.ts's own path), so no approver is left a
 * request for a link that is gone. Returns how many links went and which requests were withdrawn.
 */
export async function deleteReferralLinksFor(tx: Tx, investorId: string): Promise<{ links: number; withdrawnRequests: number }> {
  const pending = await tx.agentReferralLink.findMany({ where: { investorId, status: "pending_approval" }, select: { id: true } });
  let withdrawnRequests = 0;
  for (const link of pending) {
    withdrawnRequests += await cancelPendingRequestsInTx(
      tx,
      { entityType: "agent_referral", action: "relink", entityId: link.id },
      "The investor's test account was removed, so this change of agent no longer applies.",
    );
  }
  const links = (await tx.agentReferralLink.deleteMany({ where: { investorId } })).count;
  return { links, withdrawnRequests };
}
