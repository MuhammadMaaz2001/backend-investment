import { ConflictError, NotFoundError } from "../../errors/AppError";
import { lockKycCase } from "../../kyc/caseLock";
import { getRedis } from "../../lib/redis";
import { logger } from "../../lib/logger";
import { revokeAllFamilies } from "../../security/refreshTokens";
import { allowBankHistoryDelete, allowKycHistoryDelete } from "../historyAllowance";
import { blockIf, nonZero, type DeletionBlocker, type DeletionInspection, type DeletionKindDefinition, type Tx } from "../types";
import { draftInvestmentBlockers, draftInvestmentFolders, draftInvestmentRows, lockDraftInvestment, removeDraftInvestments } from "./investment";

const INVESTOR_ROLES = new Set(["investor", "premium_investor"]);
const MATCHES = ["potential_match", "confirmed_match"] as const;

/** The rows of one KYC case, by table. */
async function kycCaseRows(db: Tx, kycProfileId: string): Promise<Record<string, number>> {
  const where = { kycProfileId };
  const [kycDocumentRequests, kycDocuments, companyDirectors, uboRecords, beneficialOwners, companyKyc, kycIndividualDetails, sourceOfFunds, kycVerifications, screeningResults, screeningResultChanges, riskLevelOverrides, kycRescreenFlags, kycEvents] =
    await Promise.all([
      db.kycDocumentRequest.count({ where }),
      db.kycDocument.count({ where }),
      db.companyDirector.count({ where: { companyKyc: where } }),
      db.uboRecord.count({ where: { companyKyc: where } }),
      db.beneficialOwner.count({ where }),
      db.companyKyc.count({ where }),
      db.kycIndividualDetails.count({ where }),
      db.sourceOfFunds.count({ where }),
      db.kycVerification.count({ where }),
      db.screeningResult.count({ where }),
      db.screeningResultChange.count({ where: { screeningResult: where } }),
      db.riskLevelOverride.count({ where }),
      db.kycRescreenFlag.count({ where }),
      db.kycEvent.count({ where }),
    ]);
  return { kycDocumentRequests, kycDocuments, companyDirectors, uboRecords, beneficialOwners, companyKyc, kycIndividualDetails, sourceOfFunds, kycVerifications, screeningResults, screeningResultChanges, riskLevelOverrides, kycRescreenFlags, kycEvents, kycProfiles: 1 };
}

/** The account's own rows outside KYC and investments, by table. */
async function accountRows(db: Tx, investorId: string, userId: string): Promise<Record<string, number>> {
  const [investingAccounts, jointHolders, bankPendingChanges, bankChangeHistory, agentReferralLinks, assetVisibilities, videoRequests, videoParticipants, notifications, notificationPreferences, deviceTokens, accountClosureRequests, userRoles, mfaRecoveryCodes] =
    await Promise.all([
      db.investingAccount.count({ where: { investorId } }),
      db.jointHolder.count({ where: { investingAccount: { investorId } } }),
      db.investingAccountPendingChange.count({ where: { investorId } }),
      db.investingAccountChange.count({ where: { investorId } }),
      db.agentReferralLink.count({ where: { investorId } }),
      db.assetVisibility.count({ where: { investorId } }),
      db.videoRequest.count({ where: { investorId } }),
      db.videoParticipant.count({ where: { OR: [{ userId }, { videoRequest: { investorId } }] } }),
      db.notification.count({ where: { userId } }),
      db.notificationPreference.count({ where: { userId } }),
      db.deviceToken.count({ where: { userId } }),
      db.accountClosureRequest.count({ where: { userId } }),
      db.userRole.count({ where: { userId } }),
      db.mfaRecoveryCode.count({ where: { userId } }),
    ]);
  return { investingAccounts, jointHolders, bankPendingChanges, bankChangeHistory, agentReferralLinks, assetVisibilities, videoRequests, videoParticipants, notifications, notificationPreferences, deviceTokens, accountClosureRequests, userRoles, mfaRecoveryCodes };
}

async function draftIdsOf(db: Tx, investorId: string): Promise<string[]> {
  const drafts = await db.investment.findMany({ where: { investorId, status: "draft" }, select: { id: true }, orderBy: { id: "asc" } });
  return drafts.map((d) => d.id);
}

/**
 * A test investor account with no money history: no ledger account, no investment beyond unsigned drafts (which go with it), no signed
 * agreement, refund, withdrawal, statement, commission or RFID, and a KYC case that never received a decision (no review at all) and never
 * screened as a possible or confirmed match. Any support ticket, document, agent note or approved agent link also blocks it.
 *
 * What goes: the account, its profile, its unsigned drafts, the whole KYC case (its append-only history through the triggers' own allowance,
 * historyAllowance.ts), bank details and their history, sign-up agent links, notifications, devices and closure requests. Its files: the
 * `kyc/{investorId}/` folder and the drafts' signature folders.
 */
export const investorDeletion: DeletionKindDefinition = {
  async lock(tx, id) {
    const found = await tx.investorProfile.findUnique({ where: { id }, select: { userId: true, kycProfile: { select: { id: true } } } });
    if (!found) throw new NotFoundError("Investor");
    // Envelopes and investments first, as signing and the investor's own corrections take them (envelope, then investment / profile / case),
    // then the KYC case as compliance takes it (pending request, case), then the account rows.
    const drafts = await draftIdsOf(tx, id);
    for (const draftId of drafts) await lockDraftInvestment(tx, draftId);
    if (found.kycProfile) await lockKycCase(tx, found.kycProfile.id);
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${found.userId}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM investor_profiles WHERE id = ${id}::uuid FOR UPDATE`;
    // A draft committed while the locks were being taken was not locked: start again rather than delete past it.
    const after = await draftIdsOf(tx, id);
    if (after.join() !== drafts.join()) throw new ConflictError("This investor's draft investments changed just now. Please try again.");
  },

  async inspect(db, id): Promise<DeletionInspection> {
    const profile = await db.investorProfile.findUnique({
      where: { id },
      select: { fullName: true, userId: true, investorRfid: true, kycProfile: { select: { id: true, status: true, approvedAt: true, pendingApprovalRequestId: true } } },
    });
    if (!profile) throw new NotFoundError("Investor");
    const { userId } = profile;
    const kycId = profile.kycProfile?.id ?? null;
    const drafts = await draftIdsOf(db, id);

    const [roles, ledgerAccounts, investments, moneyRecords, kycReviews, kycMatches, kycApprovals, tickets, documents, signatures, signedRecipients, agentNotes, approvedLinks, accountApprovals] = await Promise.all([
      db.userRole.findMany({ where: { userId }, select: { roleKey: true } }),
      db.ledgerAccount.count({ where: { ownerType: "investor", ownerId: id } }),
      db.investment.count({ where: { investorId: id, status: { not: "draft" } } }),
      Promise.all([
        db.refund.count({ where: { investorId: id } }),
        db.withdrawal.count({ where: { investorId: id } }),
        db.maturitySettlement.count({ where: { investorId: id } }),
        db.maturityRequest.count({ where: { investorId: id } }),
        db.earlyExitRequest.count({ where: { investorId: id } }),
        db.commission.count({ where: { investorId: id } }),
        db.commissionAssessment.count({ where: { investorId: id } }),
        db.statement.count({ where: { investorId: id } }),
        db.statementBatchItem.count({ where: { investorId: id } }),
      ]).then((counts) => counts.reduce((a, b) => a + b, 0)),
      kycId ? db.kycReview.count({ where: { kycProfileId: kycId } }) : 0,
      kycId
        ? Promise.all([
            db.screeningResult.count({ where: { kycProfileId: kycId, result: { in: [...MATCHES] } } }),
            db.screeningResultChange.count({ where: { screeningResult: { kycProfileId: kycId }, OR: [{ previousResult: { in: [...MATCHES] } }, { newResult: { in: [...MATCHES] } }] } }),
          ]).then(([a, b]) => a + b)
        : 0,
      kycId ? db.approvalRequest.count({ where: { entityId: kycId } }) : 0,
      db.supportTicket.count({ where: { investorId: id } }),
      db.document.count({ where: { userId } }),
      db.userSignature.count({ where: { userId } }),
      db.esignRecipient.count({ where: { userId, status: "signed" } }),
      db.agentNote.count({ where: { investorId: id } }),
      db.agentReferralLink.count({ where: { investorId: id, OR: [{ approvalRequestId: { not: null } }, { source: { not: "referral_code" } }] } }),
      db.approvalRequest.count({ where: { entityId: { in: [id, userId] } } }),
    ]);

    const blockers: DeletionBlocker[] = [];
    blockIf(blockers, roles.filter((r) => !INVESTOR_ROLES.has(r.roleKey)).length, "ACCOUNT_HAS_OTHER_ROLES", "This account also holds an administrator or agent role, so it cannot be deleted as an investor.");
    blockIf(blockers, ledgerAccounts + moneyRecords + (profile.investorRfid ? 1 : 0), "INVESTOR_HAS_MONEY_HISTORY", "Money has been recorded for this investor, so the account cannot be deleted. Deactivate it instead.");
    blockIf(blockers, investments, "INVESTOR_HAS_INVESTMENTS", "This investor has investments beyond unsigned drafts, so the account cannot be deleted.");
    blockIf(blockers, signedRecipients + signatures, "INVESTOR_HAS_SIGNED", "This investor has signed an agreement, so the account cannot be deleted.");
    const kyc = profile.kycProfile;
    blockIf(blockers, kyc && (kyc.status === "approved" || kyc.approvedAt) ? 1 : 0, "INVESTOR_KYC_APPROVED", "This investor's identity checks were approved, so the account cannot be deleted.");
    blockIf(
      blockers,
      kycReviews + kycApprovals + (kyc?.pendingApprovalRequestId ? 1 : 0),
      "INVESTOR_KYC_DECIDED",
      "A compliance decision has been recorded on this investor's identity checks, so the account cannot be deleted.",
    );
    blockIf(blockers, kycMatches, "INVESTOR_SCREENING_MATCH", "A screening of this investor found a possible or confirmed match, so the account cannot be deleted.");
    blockIf(blockers, tickets, "INVESTOR_HAS_SUPPORT_TICKETS", "This investor has support requests, so the account cannot be deleted.");
    blockIf(blockers, documents, "INVESTOR_HAS_DOCUMENTS", "Documents have been filed for this investor, so the account cannot be deleted.");
    blockIf(blockers, agentNotes, "INVESTOR_IN_AGENT_NOTES", "An agent has written notes about this investor, so the account cannot be deleted.");
    blockIf(blockers, approvedLinks + accountApprovals, "INVESTOR_HAS_APPROVALS", "An approval request concerns this investor (such as a change of agent), so the account cannot be deleted.");
    for (const draftId of drafts) {
      for (const b of await draftInvestmentBlockers(db, draftId)) {
        // The account-level blockers above already say the same thing in the investor's terms; anything else is named for the draft.
        if (!blockers.some((x) => x.code === b.code)) blockers.push({ code: b.code, message: `One of this investor's draft investments cannot be deleted: ${b.message}` });
      }
    }

    const kycCounts = kycId ? await kycCaseRows(db, kycId) : {};
    const accountCounts = await accountRows(db, id, userId);
    const draftCounts = drafts.length ? await draftInvestmentRows(db, drafts) : {};

    return {
      subject: { name: profile.fullName, userId, kycStatus: kyc?.status ?? null },
      blockers,
      willDelete: nonZero({ ...kycCounts, ...accountCounts, draftInvestments: drafts.length, ...draftCounts, investorProfiles: 1, users: 1 }),
      files: { keys: [], prefixes: [`kyc/${id}/`, ...(await draftInvestmentFolders(db, drafts))] },
    };
  },

  async remove(tx, id) {
    const profile = await tx.investorProfile.findUniqueOrThrow({ where: { id }, select: { userId: true, kycProfile: { select: { id: true } } } });
    const { userId } = profile;

    await removeDraftInvestments(tx, await draftIdsOf(tx, id));

    const kycId = profile.kycProfile?.id;
    if (kycId) {
      const company = await tx.companyKyc.findUnique({ where: { kycProfileId: kycId }, select: { id: true } });
      // Every owner type (applicant, director, UBO, beneficial owner, company) hangs off the case; their expiry alerts cascade.
      // Document requests name the case's documents, so they go first.
      await tx.kycDocumentRequest.deleteMany({ where: { kycProfileId: kycId } });
      await tx.kycDocument.deleteMany({ where: { kycProfileId: kycId } });
      if (company) {
        await tx.companyDirector.deleteMany({ where: { companyKycId: company.id } });
        await tx.uboRecord.deleteMany({ where: { companyKycId: company.id } });
      }
      await tx.beneficialOwner.deleteMany({ where: { kycProfileId: kycId } });
      if (company) await tx.companyKyc.delete({ where: { id: company.id } });
      await tx.kycIndividualDetails.deleteMany({ where: { kycProfileId: kycId } });
      await tx.sourceOfFunds.deleteMany({ where: { kycProfileId: kycId } });
      await tx.kycVerification.deleteMany({ where: { kycProfileId: kycId } });
      // The append-only history: the triggers let these through for this case only (no decision on it, checked again by the trigger).
      // Screening changes go before their results: the trigger finds a change's case through its result.
      await allowKycHistoryDelete(tx, kycId);
      await tx.kycRescreenFlag.deleteMany({ where: { kycProfileId: kycId } });
      await tx.riskLevelOverride.deleteMany({ where: { kycProfileId: kycId } });
      await tx.screeningResultChange.deleteMany({ where: { screeningResult: { kycProfileId: kycId } } });
      await tx.kycEvent.deleteMany({ where: { kycProfileId: kycId } });
      await tx.screeningResult.deleteMany({ where: { kycProfileId: kycId } });
      await tx.kycProfile.delete({ where: { id: kycId } });
    }

    await tx.jointHolder.deleteMany({ where: { investingAccount: { investorId: id } } });
    await tx.investingAccountPendingChange.deleteMany({ where: { investorId: id } });
    await allowBankHistoryDelete(tx, id);
    await tx.investingAccountChange.deleteMany({ where: { investorId: id } });
    await tx.investingAccount.deleteMany({ where: { investorId: id } });

    await tx.agentReferralLink.deleteMany({ where: { investorId: id } });
    await tx.assetVisibility.deleteMany({ where: { investorId: id } });
    await tx.videoParticipant.deleteMany({ where: { OR: [{ userId }, { videoRequest: { investorId: id } }] } });
    await tx.videoRequest.deleteMany({ where: { investorId: id } });
    await tx.notification.deleteMany({ where: { userId } });
    await tx.notificationPreference.deleteMany({ where: { userId } });
    await tx.deviceToken.deleteMany({ where: { userId } });
    await tx.accountClosureRequest.deleteMany({ where: { userId } });
    await tx.userRole.deleteMany({ where: { userId } });
    await tx.investorProfile.delete({ where: { id } });
    // Invitations and recovery codes cascade with the user.
    await tx.user.delete({ where: { id: userId } });
  },

  async afterCommit(id, inspection) {
    const userId = inspection.subject.userId;
    try {
      if (userId) await revokeAllFamilies(userId);
      await getRedis().del(`bank_change_requests:${id}`);
    } catch (err) {
      logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[deletion] could not clear a deleted investor's sessions");
    }
  },
};
