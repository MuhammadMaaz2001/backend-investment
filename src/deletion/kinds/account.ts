import { ADMIN_INVITABLE_ROLES } from "../../config/constants";
import { NotFoundError } from "../../errors/AppError";
import { logger } from "../../lib/logger";
import { getRedis } from "../../lib/redis";
import { revokeAllFamilies } from "../../security/refreshTokens";
import { blockIf, nonZero, type DeletionBlocker, type DeletionInspection, type DeletionKindDefinition, type Tx } from "../types";

/**
 * Admins and agents who never signed in, however the account was made (invited, or created with a password). "Never signed in" is both: no
 * `last_sign_in_at` and no `login_succeeded` in the audit log (the column only exists from 12 October; the log covers anyone before it).
 * Someone who never signed in cannot have acted, but anything recorded as theirs still blocks: a seeded or imported record is refused, never
 * deleted past. The super admin is never deletable. No stored files.
 */

/** Rows that record this person doing something; any of them blocks the deletion. */
async function actsRecorded(db: Tx, userId: string): Promise<number> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      _count: {
        select: {
          poolsCreated: true,
          statementBatchesBuilt: true,
          statementItemsExcluded: true,
          reportsRequested: true,
          poolsLastChanged: true,
          poolingSettingsSaved: true,
          agentsLapsedBy: true,
          commissionTiersSaved: true,
          commissionSettingsSaved: true,
          referralLinksRequested: true,
          ledgerCorrectionsRequested: true,
          packageUpdatesWritten: true,
          packageVersionsTaken: true,
          packageNotesWritten: true,
          packagePreviewLinksIssued: true,
          commissionDebtsWrittenOff: true,
          performanceYearsRaised: true,
          performanceSettingsSaved: true,
          sentInvitations: true,
          documents: true,
          accountClosureRequests: true,
          assignedTickets: true,
          ticketMessages: true,
          ticketNotes: true,
          userSignatures: true,
          esignRecipients: true,
          videoParticipants: true,
        },
      },
    },
  });
  const linked = Object.values(user?._count ?? {}).reduce((a, b) => a + b, 0);
  // Who-did-it columns with no foreign key.
  const [approvals, decisions, ledger, kycReviews, manualRecords] = await Promise.all([
    db.approvalRequest.count({ where: { OR: [{ maker: userId }, { checker: userId }, { withdrawnBy: userId }] } }),
    db.approvalDecision.count({ where: { decidedBy: userId } }),
    db.ledgerTransaction.count({ where: { OR: [{ maker: userId }, { checker: userId }] } }),
    db.kycReview.count({ where: { OR: [{ reviewer: userId }, { confirmedBy: userId }] } }),
    // Money recorded by hand names who recorded it (no foreign key to count above): payments/manualPaid.ts.
    Promise.all([db.manualPaymentRecord.count({ where: { createdBy: userId } }), db.paymentTransaction.count({ where: { manualRecordedBy: userId } })]).then(([a, b]) => a + b),
  ]);
  return linked + approvals + decisions + ledger + kycReviews + manualRecords;
}

async function signedInBlockers(db: Tx, user: { id: string; lastSignInAt: Date | null }): Promise<DeletionBlocker[]> {
  const blockers: DeletionBlocker[] = [];
  const logins = await db.auditLog.count({ where: { actor: user.id, action: "login_succeeded" } });
  blockIf(blockers, user.lastSignInAt || logins ? 1 : 0, "ACCOUNT_HAS_SIGNED_IN", "This person has signed in, so the account cannot be deleted. Deactivate it instead.");
  blockIf(blockers, await actsRecorded(db, user.id), "ACCOUNT_HAS_ACTIVITY", "Records name this person as having acted, so the account cannot be deleted. Deactivate it instead.");
  return blockers;
}

async function userRows(db: Tx, userId: string): Promise<Record<string, number>> {
  const [adminInvitations, mfaRecoveryCodes, notifications, notificationDigests, notificationPreferences, deviceTokens, userRoles] = await Promise.all([
    db.adminInvitation.count({ where: { userId } }),
    db.mfaRecoveryCode.count({ where: { userId } }),
    db.notification.count({ where: { userId } }),
    db.notificationDigest.count({ where: { userId } }),
    db.notificationPreference.count({ where: { userId } }),
    db.deviceToken.count({ where: { userId } }),
    db.userRole.count({ where: { userId } }),
  ]);
  return { adminInvitations, mfaRecoveryCodes, notifications, notificationDigests, notificationPreferences, deviceTokens, userRoles, users: 1 };
}

async function removeUser(tx: Tx, userId: string): Promise<void> {
  await tx.notification.deleteMany({ where: { userId } });
  // After the notifications that name them.
  await tx.notificationDigest.deleteMany({ where: { userId } });
  await tx.notificationPreference.deleteMany({ where: { userId } });
  await tx.deviceToken.deleteMany({ where: { userId } });
  await tx.userRole.deleteMany({ where: { userId } });
  // Invitations and recovery codes cascade.
  await tx.user.delete({ where: { id: userId } });
}

async function endSessions(userId: string | null): Promise<void> {
  if (!userId) return;
  try {
    await revokeAllFamilies(userId);
  } catch (err) {
    logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[deletion] could not clear a deleted account's sessions");
  }
}

const ADMIN_ROLE_KEYS: readonly string[] = ADMIN_INVITABLE_ROLES;

/** An admin account (admin, finance_admin or compliance_admin; never the super admin). The route is the super admin's alone. */
export const adminDeletion: DeletionKindDefinition = {
  async lock(tx, id) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundError("Admin");
  },

  async inspect(db, id): Promise<DeletionInspection> {
    const user = await db.user.findUnique({ where: { id }, select: { id: true, displayName: true, lastSignInAt: true, userRoles: { select: { roleKey: true } } } });
    const roles = user?.userRoles.map((r) => r.roleKey) ?? [];
    if (!user || !roles.some((r) => ADMIN_ROLE_KEYS.includes(r) || r === "super_admin")) throw new NotFoundError("Admin");
    const blockers: DeletionBlocker[] = [];
    if (roles.includes("super_admin")) blockers.push({ code: "ACCOUNT_IS_SUPER_ADMIN", message: "The super admin's account cannot be deleted." });
    blockIf(blockers, roles.filter((r) => !ADMIN_ROLE_KEYS.includes(r) && r !== "super_admin").length, "ACCOUNT_HAS_OTHER_ROLES", "This account also holds an investor or agent role, so it cannot be deleted as an administrator.");
    blockers.push(...(await signedInBlockers(db, user)));
    const profiles = await Promise.all([db.investorProfile.count({ where: { userId: id } }), db.agentProfile.count({ where: { userId: id } })]);
    blockIf(blockers, profiles[0] + profiles[1], "ACCOUNT_HAS_OTHER_ROLES", "This account also has an investor or agent profile, so it cannot be deleted as an administrator.");
    return { subject: { name: user.displayName, roles: [...roles].sort().join(",") }, blockers: dedupe(blockers), willDelete: nonZero(await userRows(db, id)), files: { keys: [], prefixes: [] } };
  },

  async remove(tx, id) {
    await removeUser(tx, id);
  },

  async afterCommit(id) {
    await endSessions(id);
  },
};

/** An agent account (the id is the agent profile's). Anything an agent is linked to or was paid, any note or bank detail, and any lapse or capability history blocks it. */
export const agentDeletion: DeletionKindDefinition = {
  async lock(tx, id) {
    const found = await tx.agentProfile.findUnique({ where: { id }, select: { userId: true } });
    if (!found) throw new NotFoundError("Agent");
    // As agents/service.ts locks one: the profile, then the user.
    await tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${id}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${found.userId}::uuid FOR UPDATE`;
  },

  async inspect(db, id): Promise<DeletionInspection> {
    const agent = await db.agentProfile.findUnique({
      where: { id },
      select: { agentCode: true, userId: true, user: { select: { id: true, displayName: true, lastSignInAt: true, userRoles: { select: { roleKey: true } } } } },
    });
    if (!agent) throw new NotFoundError("Agent");
    const [investors, links, investments, commissions, assessments, payments, debts, notes, bank, bankChanges, lapses, capability, investorProfile] = await Promise.all([
      db.investorProfile.count({ where: { referredByAgentId: id } }),
      db.agentReferralLink.count({ where: { OR: [{ agentId: id }, { previousAgentId: id }] } }),
      db.investment.count({ where: { agentId: id } }),
      db.commission.count({ where: { agentId: id } }),
      db.commissionAssessment.count({ where: { agentId: id } }),
      db.commissionPayment.count({ where: { agentId: id } }),
      db.commissionDebt.count({ where: { agentId: id } }),
      db.agentNote.count({ where: { agentId: id } }),
      db.agentBankAccount.count({ where: { agentId: id } }),
      db.agentBankAccountChange.count({ where: { agentId: id } }),
      db.agentLapseEvent.count({ where: { agentId: id } }),
      db.agentCapabilityPeriod.count({ where: { agentId: id } }),
      db.investorProfile.count({ where: { userId: agent.userId } }),
    ]);
    const blockers: DeletionBlocker[] = [];
    const roles = agent.user.userRoles.map((r) => r.roleKey);
    blockIf(blockers, roles.filter((r) => r !== "agent").length + investorProfile, "ACCOUNT_HAS_OTHER_ROLES", "This account also holds another role, so it cannot be deleted as an agent.");
    blockers.push(...(await signedInBlockers(db, agent.user)));
    blockIf(blockers, investors + links + investments, "AGENT_HAS_INVESTORS", "Investors or investments are linked to this agent, so the account cannot be deleted. Deactivate it instead.");
    blockIf(blockers, commissions + assessments + payments + debts, "AGENT_HAS_COMMISSION", "Commission has been recorded for this agent, so the account cannot be deleted.");
    blockIf(blockers, notes + bank + bankChanges, "AGENT_HAS_RECORDS", "This agent has notes or bank details on record, so the account cannot be deleted.");
    blockIf(blockers, lapses + capability, "AGENT_HAS_HISTORY", "This agent has a lapse or capability review on record, so the account cannot be deleted. Deactivate it instead.");
    const bankPendingChanges = await db.agentBankPendingChange.count({ where: { agentId: id } });
    return {
      subject: { name: agent.user.displayName, agentCode: agent.agentCode, userId: agent.userId },
      blockers,
      willDelete: nonZero({ bankPendingChanges, agentProfiles: 1, ...(await userRows(db, agent.userId)) }),
      files: { keys: [], prefixes: [] },
    };
  },

  async remove(tx, id) {
    const { userId } = await tx.agentProfile.findUniqueOrThrow({ where: { id }, select: { userId: true } });
    await tx.agentBankPendingChange.deleteMany({ where: { agentId: id } });
    await tx.agentProfile.delete({ where: { id } });
    await removeUser(tx, userId);
  },

  async afterCommit(id, inspection) {
    await endSessions(inspection.subject.userId);
    try {
      await getRedis().del(`agent_bank_change_requests:${id}`);
    } catch (err) {
      logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[deletion] could not clear a deleted agent's keys");
    }
  },
};

function dedupe(blockers: DeletionBlocker[]): DeletionBlocker[] {
  return blockers.filter((b, i) => blockers.findIndex((x) => x.code === b.code) === i);
}
