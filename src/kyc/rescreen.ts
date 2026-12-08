import { Prisma, ScreeningSubjectType } from "../generated/prisma/client";
import type { KycRescreenReason } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { ConflictError } from "../errors/AppError";
import { notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { COMPLIANCE_ROLES } from "../config/constants";
import type { AgreementPartySnapshot } from "../investments/service";
import { lockKycCase, returnToUnderReviewInTx } from "./caseLock";
import { listPendingRescreenFlags } from "./screening";

/**
 * Re-screening (kyc_rescreen_flags). A flag names one person on a case who must be screened again, raised when:
 *   - the investor changes a detail they were screened on (name, identity document type or number, nationality, tax ID; for a company only the
 *     signatory's name can change), while signing the agreement or on their profile — `flagIdentityChangeInTx`;
 *   - a screening on an APPROVED case is recorded or changed as a confirmed match — the case is not reopened (kyc/adminService.ts).
 * A flag is satisfied by a sanctions AND a PEP screening of that person recorded after it (screening.ts's pendingRescreenFlags). While one waits:
 * the case cannot be approved (an approval blocker), the investor cannot commit to a new investment, and none of their investments can be
 * activated. Signing is never blocked and the investor is never told anything about it. Compliance is told (bell and email, the case id only).
 */

/** The details a person is screened on, as the agreement's party snapshot names them, and the field name a flag records for each. */
const SCREENED_DETAILS: [keyof AgreementPartySnapshot, string][] = [
  ["fullName", "fullName"],
  ["identityDocumentType", "identityDocumentType"],
  ["identityDocumentNumber", "identityDocumentNumber"],
  ["nationalityOrJurisdiction", "nationality"],
  ["taxId", "taxId"],
];

/**
 * Which screened details CHANGED between two views of the investor's party details (the field names only), compared after trimming, ignoring
 * case. A detail given for the first time (empty before) is not a change to something screened, so it is not listed.
 */
export function screenedDetailsChanged(before: AgreementPartySnapshot, after: AgreementPartySnapshot): string[] {
  return SCREENED_DETAILS.filter(([key]) => isScreenedDetailChange(before[key], after[key])).map(([, field]) => field);
}

/** A stored value replaced by a different one (trimmed, ignoring case). Empty before = given for the first time, not a change. */
export function isScreenedDetailChange(before: unknown, after: unknown): boolean {
  const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : v ?? null) || null;
  return norm(before) !== null && norm(before) !== norm(after);
}

export interface RaiseRescreenInput {
  subjectType: ScreeningSubjectType;
  subjectId: string | null;
  reason: KycRescreenReason;
  fields?: string[];
  screeningResultId?: string | null;
  raisedBy: string;
  ip?: string | null;
  /** Where the change came from, for the audit entry (ids only). */
  investmentId?: string | null;
  envelopeId?: string | null;
}

/**
 * Raises one flag on a case the caller has locked (caseLock.ts's lockKycCase). A case waiting for its second approver goes back to under
 * review (the approval it waits for no longer describes it). Audited; every compliance user is told. Returns the notification ids for the
 * caller to dispatch after its transaction commits.
 */
export async function raiseRescreenFlagInTx(
  tx: Prisma.TransactionClient,
  kyc: { id: string; status: string },
  input: RaiseRescreenInput,
): Promise<string[]> {
  const now = new Date();
  const flag = await tx.kycRescreenFlag.create({
    data: {
      kycProfileId: kyc.id,
      subjectType: input.subjectType,
      subjectId: input.subjectType === ScreeningSubjectType.applicant ? null : input.subjectId,
      reason: input.reason,
      fields: input.fields ?? [],
      screeningResultId: input.screeningResultId ?? null,
      raisedBy: input.raisedBy,
      createdAt: now,
    },
  });
  const wasWaiting = await returnToUnderReviewInTx(tx, kyc, "The case must be screened again, so its approval has to start over.");
  await auditLog(tx, {
    actor: input.raisedBy,
    action: "kyc_rescreen_required",
    entity: "kyc_profile",
    entityId: kyc.id,
    details: {
      flagId: flag.id,
      reason: flag.reason,
      subjectType: flag.subjectType,
      subjectId: flag.subjectId,
      fields: flag.fields,
      screeningResultId: flag.screeningResultId,
      investmentId: input.investmentId ?? null,
      envelopeId: input.envelopeId ?? null,
      secondApprovalWithdrawn: wasWaiting,
    },
    ip: input.ip ?? undefined,
  });
  const recipients = await getUserIdsWithRoles(COMPLIANCE_ROLES, tx);
  if (recipients.length === 0) return [];
  const { notificationIds } = await notifyMany(tx, { type: "kyc.rescreen_required", userIds: recipients, payload: { kycId: kyc.id } });
  return notificationIds;
}

/**
 * Called in the same transaction as a change to the investor's own party details (esign/service.ts's correctPartyDetails while signing, with
 * screenedDetailsChanged; investors/service.ts's updateAgreementProfile on the profile), with the screened details that changed. When any did,
 * on a case past its draft, the investor (the case's applicant; for a company, its signatory) is flagged. Locks the case (after whatever the
 * caller holds: the envelope while signing). Returns the notification ids to dispatch after commit.
 */
export async function flagIdentityChangeInTx(
  tx: Prisma.TransactionClient,
  input: {
    investorId: string;
    fields: string[];
    actorUserId: string;
    ip?: string | null;
    investmentId?: string | null;
    envelopeId?: string | null;
  },
): Promise<string[]> {
  const fields = input.fields;
  if (fields.length === 0) return [];
  const existing = await tx.kycProfile.findUnique({ where: { investorId: input.investorId }, select: { id: true } });
  if (!existing) return [];
  const kyc = await lockKycCase(tx, existing.id);
  if (kyc.status === "draft") return [];
  return raiseRescreenFlagInTx(tx, kyc, {
    subjectType: ScreeningSubjectType.applicant,
    subjectId: null,
    reason: "party_details_corrected",
    fields,
    raisedBy: input.actorUserId,
    ip: input.ip,
    investmentId: input.investmentId,
    envelopeId: input.envelopeId,
  });
}

async function investorHasPendingRescreen(db: Prisma.TransactionClient | typeof prisma, investorId: string): Promise<boolean> {
  const kyc = await db.kycProfile.findUnique({ where: { investorId }, select: { id: true } });
  if (!kyc) return false;
  return (await listPendingRescreenFlags(db, kyc.id)).length > 0;
}

/** A new commitment waits while the investor must be screened again. The message says nothing about why: the investor is never told. */
export async function assertMayCommitWhileRescreening(investorId: string): Promise<void> {
  if (await investorHasPendingRescreen(prisma, investorId)) {
    throw new ConflictError("We can't start a new investment on your account at the moment. Please contact support.");
  }
}

/** Every activation (investments/activation.ts's completeActivation: a single, pooled or reinvested investment) waits while the investor must be screened again. Admin-facing. */
export async function assertMayActivateWhileRescreening(tx: Prisma.TransactionClient, investorId: string): Promise<void> {
  if (await investorHasPendingRescreen(tx, investorId)) {
    throw new ConflictError(
      "Compliance must screen this investor again before the investment can be activated: their name or identity details changed, or a screening found a confirmed match. The approval can be decided once the new screening is recorded.",
    );
  }
}
