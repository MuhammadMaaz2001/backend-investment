import { prisma } from "../lib/prisma";
import { actorOf, resolveActors } from "../lib/actors";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { notify, enqueueDispatch } from "../notifications/service";
import { getPresignedGetUrl } from "../lib/s3";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors/AppError";
import { COMPLIANCE_ROLES, S3_PRESIGN_EXPIRY_SECONDS } from "../config/constants";
import { KycProvider, Prisma, RiskLevel, ScreeningResultValue, ScreeningSubjectType, ScreeningType, type KycDocument } from "../generated/prisma/client";
import { runAfterCommit, type RequestMeta } from "../approvals/service";
import { buildRequiredSubjects, computeApprovalBlockers, computeEffectiveScreenings, getApprovalBlockers, pendingRescreenFlags } from "./screening";
import { RISK_RANK, recomputeSuggestedRiskLevel } from "./risk";
import { EXPIRY_ALERT_CATEGORIES, daysUntilExpiry, documentTitle, expiredDocumentBlockers, expiryWindowEnd, withExpiryState } from "./documentExpiry";
import { applyDocumentDecisionInTx } from "./documentRequests";
import { lockKycCase, returnToUnderReviewInTx } from "./caseLock";
import { finalizeApprovalInTx, raiseHighRiskApprovalInTx } from "./approval";
import { raiseRescreenFlagInTx } from "./rescreen";
import { nameScriptIssuesFor } from "./nameScript";
import { isoDay, todayUtc } from "../commissions/dates";
import {
  ChangeScreeningResultInput,
  DecisionInput,
  QueueQueryInput,
  RiskLevelOverrideInput,
  ScreeningInput,
  UpdateDocumentStatusInput,
} from "./adminSchema";

// The compliance roles live in config/constants.ts (the one list: compliance_admin, admin and super_admin). Re-exported for the modules that
// already import it from here. Every compliance write checks it IN the service too (defense in depth: the check holds even if a route is ever
// wired without the router's roleGuard).
export { COMPLIANCE_ROLES };

function assertComplianceRole(roles: string[]) {
  if (!roles.some((r) => COMPLIANCE_ROLES.includes(r as (typeof COMPLIANCE_ROLES)[number]))) {
    throw new ForbiddenError("Only a compliance admin, an admin or the super admin may do this");
  }
}

/** Who acts on a case: the user and their roles. */
export interface ComplianceActor {
  id: string;
  roles: string[];
}

// Who is told "a case is awaiting review" (kyc/service.ts's B9 submit): every holder of COMPLIANCE_ROLES — exactly the people the
// /admin/compliance router admits, so nobody told is unable to act and nobody who can act is left uninformed.
//
// `client` accepts a `Prisma.TransactionClient` (a plain PrismaClient also satisfies this type) so a caller inside a `$transaction` can read a
// consistent view without a second, unrelated connection.
export async function getComplianceRecipientUserIds(client: Prisma.TransactionClient = prisma): Promise<string[]> {
  const rows = await client.userRole.findMany({
    where: { roleKey: { in: COMPLIANCE_ROLES } },
    select: { userId: true },
    distinct: ["userId"],
  });
  return rows.map((r) => r.userId);
}

// The queue lists every case past its draft. `pending` is a display rename of the real `submitted` status (not yet opened by an admin), distinct
// from `under_review` (an admin has opened it, see getCase). `awaiting_second_approval` is a High-risk case its first approver approved, waiting
// for a different person to confirm it (kyc/approval.ts).
const QUEUE_STATUSES = ["pending", "under_review", "awaiting_second_approval", "more_info_requested", "approved", "rejected"] as const;

/** The cases an admin still has to act on (`GET /admin/compliance/queue?awaitingReview=true`). A case awaiting its second approver is acted on in
 * the Approval Center, so it is not one of them. */
const AWAITING_REVIEW_STATUSES = ["pending", "under_review"] as const;

/** How many cases await review: the same set the queue lists with awaitingReview=true. */
export async function countCasesAwaitingReview(): Promise<number> {
  return prisma.kycProfile.count({ where: { status: { in: ["submitted", "under_review"] } } });
}

/** Names the admin on each row ({id, name, email}) instead of returning their bare id — admin
 * responses only; the investor-facing KYC projections never carry a reviewer (investorSafeFields.ts). */
async function actorsFor(ids: (string | null | undefined)[]) {
  return resolveActors(prisma, ids);
}

function rawStatusFor(queueStatus: (typeof QUEUE_STATUSES)[number]): string {
  return queueStatus === "pending" ? "submitted" : queueStatus;
}

interface QueueRow {
  kycId: string;
  investorName: string;
  email: string;
  kycType: string | null;
  status: string;
  submittedAt: Date | null;
  riskScore: number | null;
  riskLevel: RiskLevel | null;
}

function groupChangesByResultId<T extends { screeningResultId: string }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const bucket = map.get(row.screeningResultId);
    if (bucket) bucket.push(row);
    else map.set(row.screeningResultId, [row]);
  }
  return map;
}

function groupByProfile<T extends { kycProfileId: string }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const bucket = map.get(row.kycProfileId);
    if (bucket) bucket.push(row);
    else map.set(row.kycProfileId, [row]);
  }
  return map;
}

// C1 — sorted descending by each case's most recent activity date: GREATEST(submitted_at, COALESCE(last_reviewed_at, submitted_at)). Raw SQL
// (not a typed Prisma orderBy) since Prisma has no computed-expression sort; the count query mirrors the same WHERE via the shared fromClause.
export async function getQueue(input: QueueQueryInput) {
  const listed: readonly (typeof QUEUE_STATUSES)[number][] = input.awaitingReview ? AWAITING_REVIEW_STATUSES : QUEUE_STATUSES;
  const statusCondition = input.status
    ? listed.includes(input.status)
      ? Prisma.sql`kp.status = ${rawStatusFor(input.status)}::"KycProfileStatus"`
      : Prisma.sql`FALSE`
    : Prisma.sql`kp.status IN (${Prisma.join(listed.map((s) => Prisma.sql`${rawStatusFor(s)}::"KycProfileStatus"`))})`;

  const riskCondition = input.riskLevel
    ? Prisma.sql`AND kp.risk_level = ${input.riskLevel}::"RiskLevel"`
    : Prisma.empty;

  // The app's own date, bound (never the database's clock); the same window and categories as the daily expiry alerts.
  const expiringCondition = input.documentsExpiring
    ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM kyc_documents d
        WHERE d.kyc_profile_id = kp.id
          AND d.expiry_date IS NOT NULL
          AND d.expiry_date <= ${isoDay(expiryWindowEnd(todayUtc()))}::date
          AND d.status <> 'rejected'::"KycDocumentStatus"
          AND d.superseded_by_id IS NULL
          AND d.category IN (${Prisma.join(EXPIRY_ALERT_CATEGORIES.map((c) => Prisma.sql`${c}::"KycDocCategory"`))})
      )`
    : Prisma.empty;

  // SQL twin of screening.ts's pendingRescreenFlags (the row flag below), so the filter pages and counts in the database: a flag is pending
  // until the same subject has both a sanctions and a PEP screening created after it. tests/kyc/queue-rescreen-filter.test.ts holds the two
  // to the same answer.
  const screenedAfterFlag = (type: ScreeningType) => Prisma.sql`EXISTS (
    SELECT 1 FROM screening_results s
    WHERE s.kyc_profile_id = f.kyc_profile_id
      AND s.subject_type = f.subject_type
      AND s.subject_id IS NOT DISTINCT FROM f.subject_id
      AND s.screening_type = ${type}::"ScreeningType"
      AND s.created_at > f.created_at
  )`;
  const rescreenCondition = input.rescreenRequired
    ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM kyc_rescreen_flags f
        WHERE f.kyc_profile_id = kp.id
          AND NOT (${screenedAfterFlag(ScreeningType.sanctions)} AND ${screenedAfterFlag(ScreeningType.pep)})
      )`
    : Prisma.empty;

  const fromClause = Prisma.sql`
    FROM kyc_profiles kp
    JOIN investor_profiles ip ON ip.id = kp.investor_id
    JOIN users u ON u.id = ip.user_id
    WHERE ${statusCondition} ${riskCondition} ${expiringCondition} ${rescreenCondition}
  `;

  const [items, countRows] = await Promise.all([
    prisma.$queryRaw<QueueRow[]>(Prisma.sql`
      SELECT
        kp.id AS "kycId",
        ip.full_name AS "investorName",
        u.email AS "email",
        kp.kyc_type AS "kycType",
        CASE WHEN kp.status = 'submitted'::"KycProfileStatus" THEN 'pending' ELSE kp.status::text END AS "status",
        kp.submitted_at AS "submittedAt",
        kp.risk_score AS "riskScore",
        kp.risk_level AS "riskLevel"
      ${fromClause}
      ORDER BY GREATEST(kp.submitted_at, COALESCE(kp.last_reviewed_at, kp.submitted_at)) DESC
      LIMIT ${input.pageSize}
      OFFSET ${(input.page - 1) * input.pageSize}
    `),
    prisma.$queryRaw<{ count: bigint }[]>(Prisma.sql`
      SELECT COUNT(*) AS count
      ${fromClause}
    `),
  ]);

  // Per-row flags, computed in application code from the same rules every other read uses (screening.ts, nameScript.ts) rather than a second,
  // subtly different SQL-only definition. One batched query per kind for the whole page, never one per row.
  const kycIds = items.map((i) => i.kycId);
  const [screeningRows, flagRows, nameIssues] = kycIds.length
    ? await Promise.all([
        prisma.screeningResult.findMany({ where: { kycProfileId: { in: kycIds } } }),
        prisma.kycRescreenFlag.findMany({ where: { kycProfileId: { in: kycIds } } }),
        nameScriptIssuesFor(kycIds),
      ])
    : [[], [], new Map()];
  const rowsByProfile = groupByProfile(screeningRows);
  const flagsByProfile = groupByProfile(flagRows);

  const itemsWithFlags = items.map((item) => {
    const rows = rowsByProfile.get(item.kycId) ?? [];
    const effective = [...computeEffectiveScreenings(rows).values()];
    return {
      ...item,
      // 0 = never screened; > 0 with both flags below false = screened and all clear (riskLevel alone can't tell the two apart).
      screeningCount: effective.length,
      hasPendingReview: effective.some((e) => e.result === ScreeningResultValue.potential_match),
      hasBlock: effective.some((e) => e.result === ScreeningResultValue.confirmed_match),
      rescreenRequired: pendingRescreenFlags(flagsByProfile.get(item.kycId) ?? [], rows).length > 0,
      nameNotLatin: (nameIssues.get(item.kycId)?.length ?? 0) > 0,
    };
  });

  return { items: itemsWithFlags, total: Number(countRows[0].count) };
}

// C2 — first-open side effect: if the case is currently `submitted`, opening it here transitions it to `under_review`, once. Any other status is
// left untouched, making this naturally idempotent.
export async function getCase(kycId: string, ctx?: AuditContext) {
  const profile = await prisma.kycProfile.findUnique({
    where: { id: kycId },
    include: {
      investor: true,
      individualDetails: true,
      companyKyc: { include: { directors: true, uboRecords: true } },
      documents: true,
      sourceOfFunds: true,
      beneficialOwners: true,
      screeningResults: true,
      reviews: true,
      events: { orderBy: { createdAt: "asc" } },
      riskLevelOverrides: { orderBy: { createdAt: "asc" } },
      rescreenFlags: { orderBy: { createdAt: "asc" } },
      pendingApprovalRequest: true,
    },
  });
  if (!profile) throw new NotFoundError("KYC case");

  if (profile.status === "submitted") {
    const now = new Date();
    const event = await prisma.$transaction(async (tx) => {
      // Conditional, so a decision racing this first open is never overwritten.
      const moved = await tx.kycProfile.updateMany({ where: { id: kycId, status: "submitted" }, data: { status: "under_review", updatedAt: now } });
      if (moved.count === 0) return null;
      await tx.investorProfile.update({
        where: { id: profile.investorId },
        data: { kycStatus: "under_review", updatedAt: now },
      });
      // Same transaction as the status change above — an event can never exist without its transition, or vice versa.
      return tx.kycEvent.create({ data: { kycProfileId: kycId, type: "under_review", createdAt: now } });
    });
    if (event) {
      profile.status = "under_review";
      profile.updatedAt = now;
      profile.events = [...profile.events, event];
    }
  }

  const documents = await Promise.all(
    profile.documents.map(async (doc) => ({
      ...withExpiryState(doc),
      supersededByTitle: supersededTitleOf(doc, profile.documents),
      viewUrl: await getPresignedGetUrl(doc.fileUrl, S3_PRESIGN_EXPIRY_SECONDS),
    })),
  );
  // Every document of the case just got a viewing link: that is the moment an admin can see them, so it is the audited event.
  if (ctx && documents.length > 0) {
    await auditLog(prisma, { actor: ctx.actorId, action: "kyc_documents_viewed", entity: "kyc_profile", entityId: kycId, details: { documentIds: documents.map((d) => d.id) }, ip: ctx.ip });
  }

  // Every subject this case must screen, and per screening row whose result it is, whether it is the effective one, and its full change history.
  const requiredSubjects = buildRequiredSubjects(profile);
  const effectiveMap = computeEffectiveScreenings(profile.screeningResults);
  const changesByResultId = profile.screeningResults.length
    ? groupChangesByResultId(
        await prisma.screeningResultChange.findMany({
          where: { screeningResultId: { in: profile.screeningResults.map((s) => s.id) } },
          orderBy: { changedAt: "asc" },
        }),
      )
    : new Map<string, Awaited<ReturnType<typeof prisma.screeningResultChange.findMany>>>();
  const labelByKey = new Map(requiredSubjects.map((s) => [`${s.subjectType}:${s.subjectId ?? ""}`, s.label]));
  const labelFor = (subjectType: string, subjectId: string | null) => labelByKey.get(`${subjectType}:${subjectId ?? ""}`) ?? subjectType;

  const screeningResults = profile.screeningResults.map((sr) => {
    const key = `${sr.subjectType}:${sr.subjectId ?? ""}`;
    const effective = effectiveMap.get(`${key}:${sr.screeningType}`);
    return {
      ...sr,
      subjectLabel: labelFor(sr.subjectType, sr.subjectId),
      isEffective: effective?.screeningResultId === sr.id,
      changes: changesByResultId.get(sr.id) ?? [],
    };
  });

  const pendingFlagIds = new Set(pendingRescreenFlags(profile.rescreenFlags, profile.screeningResults).map((f) => f.id));
  const nameScriptIssues = (await nameScriptIssuesFor([kycId])).get(kycId) ?? [];
  const pendingRequest = profile.status === "awaiting_second_approval" ? profile.pendingApprovalRequest : null;
  const pendingPayload = (pendingRequest?.payload ?? null) as { firstApproverId?: string; notes?: string; highRiskJustification?: string } | null;

  const {
    investor: _investor,
    individualDetails,
    companyKyc,
    documents: _rawDocuments,
    sourceOfFunds,
    beneficialOwners,
    screeningResults: _rawScreeningResults,
    riskLevelOverrides,
    reviews,
    events,
    rescreenFlags,
    pendingApprovalRequest: _pendingApprovalRequest,
    ...kycProfile
  } = profile;

  const actors = await actorsFor([
    kycProfile.reviewedBy,
    ...screeningResults.flatMap((sr) => [sr.reviewedBy, ...sr.changes.map((c) => c.changedBy)]),
    ...riskLevelOverrides.map((o) => o.overriddenBy),
    ...reviews.flatMap((r) => [r.reviewer, r.confirmedBy]),
    pendingPayload?.firstApproverId,
  ]);

  return {
    kycProfile: { ...kycProfile, reviewedBy: actorOf(kycProfile.reviewedBy, actors) },
    individualDetails,
    companyKyc,
    directors: companyKyc?.directors ?? [],
    beneficialOwners,
    documents,
    sourceOfFunds,
    requiredSubjects: requiredSubjects.map((s) => ({
      subjectType: s.subjectType,
      subjectId: s.subjectId,
      subjectLabel: s.label,
    })),
    screeningResults: screeningResults.map((sr) => ({
      ...sr,
      reviewedBy: actorOf(sr.reviewedBy, actors),
      changes: sr.changes.map((c) => ({ ...c, changedBy: actorOf(c.changedBy, actors)! })),
    })),
    riskLevelOverrides: riskLevelOverrides.map((o) => ({ ...o, overriddenBy: actorOf(o.overriddenBy, actors)! })),
    reviews: reviews.map((r) => ({ ...r, reviewer: actorOf(r.reviewer, actors)!, confirmedBy: actorOf(r.confirmedBy, actors) })),
    // Same investor-safe shape (type + createdAt) as GET /kyc/me's events[].
    events: events.map((e) => ({ type: e.type, createdAt: e.createdAt })),
    // What stops an approval right now (the same list the approve decision refuses with).
    approvalBlockers: [...computeApprovalBlockers(requiredSubjects, profile.screeningResults, rescreenFlags), ...expiredDocumentBlockers(profile.documents, requiredSubjects)],
    // Every re-screen flag ever raised on the case, and whether it still waits for a new sanctions and PEP screening.
    rescreenFlags: rescreenFlags.map((f) => ({
      id: f.id,
      subjectType: f.subjectType,
      subjectId: f.subjectId,
      subjectLabel: labelFor(f.subjectType, f.subjectId),
      reason: f.reason,
      fields: f.fields,
      screeningResultId: f.screeningResultId,
      raisedAt: f.createdAt,
      pending: pendingFlagIds.has(f.id),
    })),
    // While the case waits for its second approver: the request, who approved first and what they wrote.
    pendingSecondApproval: pendingRequest
      ? {
          approvalRequestId: pendingRequest.id,
          firstApprover: actorOf(pendingPayload?.firstApproverId, actors),
          raisedAt: pendingRequest.createdAt,
          notes: pendingPayload?.notes ?? null,
          highRiskJustification: pendingPayload?.highRiskJustification ?? null,
        }
      : null,
    // Names stored before the Latin-script rule that are not in Latin script (which name, never the value). Nothing is changed.
    nameScriptIssues,
  };
}

// Verifies a director/UBO/beneficial-owner subjectId genuinely belongs to this KYC case. Applicant subjects carry no subjectId.
async function assertScreeningSubjectBelongsToCase(db: Prisma.TransactionClient, kycId: string, subjectType: string, subjectId: string) {
  const belongsToCase =
    subjectType === "director"
      ? await db.companyDirector.findFirst({ where: { id: subjectId, companyKyc: { kycProfileId: kycId } } })
      : subjectType === "ubo"
        ? await db.uboRecord.findFirst({ where: { id: subjectId, companyKyc: { kycProfileId: kycId } } })
        : await db.beneficialOwner.findFirst({ where: { id: subjectId, kycProfileId: kycId } });
  if (!belongsToCase) {
    throw new BadRequestError(`subjectId does not belong to a ${subjectType} on this KYC case`);
  }
}

/**
 * After a screening is recorded or changed, under the case lock: a case waiting for its second approver goes back to under review, and a
 * confirmed match on an APPROVED case flags that person for re-screening (the case is not reopened; compliance is told). Returns the
 * notification ids to dispatch after commit.
 */
async function afterScreeningWrite(
  tx: Prisma.TransactionClient,
  kyc: { id: string; status: string },
  screening: { id: string; subjectType: ScreeningSubjectType; subjectId: string | null; result: ScreeningResultValue },
  actorId: string,
  ip: string | null | undefined,
): Promise<string[]> {
  await returnToUnderReviewInTx(tx, kyc, "A screening on the case changed while it waited for its second approval.");
  if (kyc.status !== "approved" || screening.result !== ScreeningResultValue.confirmed_match) return [];
  return raiseRescreenFlagInTx(tx, kyc, {
    subjectType: screening.subjectType,
    subjectId: screening.subjectId,
    reason: "confirmed_match_after_approval",
    screeningResultId: screening.id,
    raisedBy: actorId,
    ip,
  });
}

// C3
export async function recordScreening(kycId: string, actor: ComplianceActor, input: ScreeningInput, meta: RequestMeta = {}) {
  assertComplianceRole(actor.roles);

  const { screeningResult, riskLevel, suggestedRiskLevel, notificationIds } = await prisma.$transaction(async (tx) => {
    const kyc = await lockKycCase(tx, kycId);
    if (input.subjectId && input.subjectType !== "applicant") {
      await assertScreeningSubjectBelongsToCase(tx, kycId, input.subjectType, input.subjectId);
    }
    const now = new Date();
    const result = await tx.screeningResult.create({
      data: {
        kycProfileId: kycId,
        subjectType: input.subjectType,
        subjectId: input.subjectType === "applicant" ? null : input.subjectId,
        screeningType: input.screeningType,
        provider: KycProvider.manual,
        result: input.result,
        matchDetails: input.matchDetails as Prisma.InputJsonValue | undefined,
        reviewedBy: actor.id,
        reviewedAt: now,
        createdAt: now,
      },
    });
    await auditLog(tx, {
      actor: actor.id,
      action: "screening_recorded",
      entity: "screening_result",
      entityId: result.id,
      details: { kycProfileId: kycId, subjectType: result.subjectType, subjectId: result.subjectId, screeningType: result.screeningType, result: result.result },
      ip: meta.ip ?? undefined,
    });
    // Recording a screening result can change the case's suggested (and, unless overridden, effective) risk level — section 4.
    const suggested = await recomputeSuggestedRiskLevel(tx, kycId);
    const notificationIds = await afterScreeningWrite(tx, kyc, result, actor.id, meta.ip);
    const updatedProfile = await tx.kycProfile.findUniqueOrThrow({ where: { id: kycId } });
    return { screeningResult: result, riskLevel: updatedProfile.riskLevel as RiskLevel, suggestedRiskLevel: suggested, notificationIds };
  });
  await enqueueDispatch(notificationIds);

  const actors = await actorsFor([screeningResult.reviewedBy]);
  return { screeningResult: { ...screeningResult, reviewedBy: actorOf(screeningResult.reviewedBy, actors) }, riskLevel, suggestedRiskLevel };
}

// C3b — change an existing screening result's value. The previous value, new value, who, when, and why are recorded in
// screening_result_changes (append-only) in the same transaction as the in-place update, so nothing is ever lost.
const ALLOWED_RESULT_TRANSITIONS: Record<ScreeningResultValue, ScreeningResultValue[]> = {
  [ScreeningResultValue.potential_match]: [ScreeningResultValue.clear, ScreeningResultValue.confirmed_match],
  [ScreeningResultValue.confirmed_match]: [ScreeningResultValue.clear],
  [ScreeningResultValue.clear]: [],
};

export async function changeScreeningResult(
  kycId: string,
  screeningResultId: string,
  actorId: string,
  actorRoles: string[],
  input: ChangeScreeningResultInput,
  meta: RequestMeta = {},
) {
  assertComplianceRole(actorRoles);

  const { screeningResult, change, riskLevel, suggestedRiskLevel, notificationIds } = await prisma.$transaction(async (tx) => {
    const kyc = await lockKycCase(tx, kycId);
    const existing = await tx.screeningResult.findFirst({ where: { id: screeningResultId, kycProfileId: kycId } });
    if (!existing) throw new NotFoundError("Screening result");

    // Only the currently EFFECTIVE row for this (subject, screeningType) — the most recent one — may be changed: an older row no longer counts
    // toward anything, so changing it would leave the real effective row (and whatever it says) untouched.
    const siblingRows = await tx.screeningResult.findMany({
      where: { kycProfileId: kycId, subjectType: existing.subjectType, subjectId: existing.subjectId, screeningType: existing.screeningType },
    });
    const effective = [...computeEffectiveScreenings(siblingRows).values()][0];
    if (effective && effective.screeningResultId !== existing.id) {
      throw new BadRequestError(
        "This screening result is no longer effective for its subject and screening type — a more recent result " +
          `(id: ${effective.screeningResultId}) supersedes it. Change that one instead.`,
      );
    }

    const allowedTargets = ALLOWED_RESULT_TRANSITIONS[existing.result];
    if (!allowedTargets.includes(input.result)) {
      throw new BadRequestError(`Cannot change a "${existing.result}" result to "${input.result}"`);
    }

    const now = new Date();
    const updated = await tx.screeningResult.update({
      where: { id: screeningResultId },
      data: { result: input.result, reviewedBy: actorId, reviewedAt: now },
    });
    const changeRow = await tx.screeningResultChange.create({
      data: { screeningResultId, previousResult: existing.result, newResult: input.result, reason: input.reason, changedBy: actorId, changedAt: now },
    });
    // A confirmed match cleared here still counts: the case stays High risk and needs two people to approve it (kyc/risk.ts).
    const suggested = await recomputeSuggestedRiskLevel(tx, kycId);

    await auditLog(tx, {
      actor: actorId,
      action: "screening_result_change",
      entity: "screening_result",
      entityId: screeningResultId,
      details: { previousResult: existing.result, newResult: input.result, reason: input.reason },
      ip: meta.ip ?? undefined,
    });
    const notificationIds = await afterScreeningWrite(tx, kyc, updated, actorId, meta.ip);
    const updatedProfile = await tx.kycProfile.findUniqueOrThrow({ where: { id: kycId } });

    return { screeningResult: updated, change: changeRow, riskLevel: updatedProfile.riskLevel as RiskLevel, suggestedRiskLevel: suggested, notificationIds };
  });
  await enqueueDispatch(notificationIds);

  const actors = await actorsFor([screeningResult.reviewedBy, change.changedBy]);
  return {
    screeningResult: { ...screeningResult, reviewedBy: actorOf(screeningResult.reviewedBy, actors) },
    change: { ...change, changedBy: actorOf(change.changedBy, actors)! },
    riskLevel,
    suggestedRiskLevel,
  };
}

// Section 4 — override the case's effective risk level. Raising (new rank >= suggested rank) needs no reason; lowering below the suggestion
// requires one. A suggested High (a declared PEP, or a confirmed match now or ever) is a floor: no override goes below it (409). Every override
// is recorded in risk_level_overrides (append-only) with the suggestion at the time, the previous level, the new level, who, when, and why.
export async function overrideRiskLevel(kycId: string, actorId: string, actorRoles: string[], input: RiskLevelOverrideInput, meta: RequestMeta = {}) {
  assertComplianceRole(actorRoles);

  const { kycProfile, override } = await prisma.$transaction(async (tx) => {
    const kyc = await lockKycCase(tx, kycId);
    // Judged on the current rule, not a suggestion stored before it.
    const suggested = await recomputeSuggestedRiskLevel(tx, kycId);
    const current = await tx.kycProfile.findUniqueOrThrow({ where: { id: kycId } });
    const currentEffective = current.riskLevel ?? RiskLevel.low;

    if (suggested === RiskLevel.high && input.level !== RiskLevel.high) {
      throw new ConflictError(
        "This case is High risk because the investor is politically exposed or a screening found a confirmed match (now or earlier), so its risk level cannot be set below High.",
      );
    }
    if (RISK_RANK[input.level] < RISK_RANK[suggested] && !input.reason) {
      throw new BadRequestError("A written reason is required when overriding the risk level below the suggested level");
    }

    const now = new Date();
    const overrideRow = await tx.riskLevelOverride.create({
      data: { kycProfileId: kycId, suggestedLevel: suggested, previousLevel: currentEffective, newLevel: input.level, reason: input.reason, overriddenBy: actorId, createdAt: now },
    });
    await tx.kycProfile.update({ where: { id: kycId }, data: { riskLevel: input.level, riskLevelOverridden: true, updatedAt: now } });
    await returnToUnderReviewInTx(tx, kyc, "The case's risk level changed while it waited for its second approval.");

    await auditLog(tx, {
      actor: actorId,
      action: "risk_level_override",
      entity: "kyc_profile",
      entityId: kycId,
      details: { previousLevel: currentEffective, suggestedLevel: suggested, newLevel: input.level, reason: input.reason },
      ip: meta.ip ?? undefined,
    });

    return { kycProfile: await tx.kycProfile.findUniqueOrThrow({ where: { id: kycId } }), override: overrideRow };
  });

  const actors = await actorsFor([kycProfile.reviewedBy, override.overriddenBy]);
  return {
    kycProfile: { ...kycProfile, reviewedBy: actorOf(kycProfile.reviewedBy, actors) },
    override: { ...override, overriddenBy: actorOf(override.overriddenBy, actors)! },
  };
}

/** Which decisions a case in each status can take. Opening a case moves it to under review, but a decision may come before anyone opens it. */
const DECIDABLE: Record<string, readonly DecisionInput["decision"][]> = {
  submitted: ["approve", "reject", "request_more_info"],
  under_review: ["approve", "reject", "request_more_info"],
  // Waiting for its second approver: it is confirmed (or not) in the approval; rejecting it or asking for more information withdraws that.
  awaiting_second_approval: ["reject", "request_more_info"],
};

function refusalFor(status: string, decision: DecisionInput["decision"]): string {
  if (status === "awaiting_second_approval" && decision === "approve") {
    return "This case is already approved by one person and is waiting for a different person to confirm it. Confirm it from its approval request.";
  }
  if (status === "draft") return "This case has not been submitted yet, so no decision can be made on it.";
  if (status === "more_info_requested") return "This case is waiting for the investor to send more information. Decide it once they resubmit.";
  if (status === "approved") return "This case is already approved.";
  if (status === "rejected") return "This case has already been rejected.";
  return "This case cannot take that decision now.";
}

// C4 — every decision runs under the case lock (lockKycCase) and only from a status that can take it (409 otherwise). Approval: the safety net
// (screening, re-screen flags) on the current data (422 `details.blockers`); a High-risk case needs a written justification (400) and two people
// (kyc/approval.ts): the first approver's decision leaves the case awaiting_second_approval and raises the request, unless they are the super
// admin (approved at once, with a fresh authenticator code).
export async function recordDecision(kycId: string, reviewer: ComplianceActor, meta: RequestMeta, input: DecisionInput) {
  assertComplianceRole(reviewer.roles);

  const result = await prisma.$transaction(async (tx) => {
    const kyc = await lockKycCase(tx, kycId);
    if (!DECIDABLE[kyc.status]?.includes(input.decision)) throw new ConflictError(refusalFor(kyc.status, input.decision));

    let flaggedDocumentIds: string[] = [];
    if (input.decision === "request_more_info" && input.requestedDocs?.length) {
      flaggedDocumentIds = input.requestedDocs.map((d) => d.documentId);
      const owned = await tx.kycDocument.findMany({ where: { id: { in: flaggedDocumentIds }, kycProfileId: kycId }, select: { id: true } });
      const ownedIds = new Set(owned.map((d) => d.id));
      const unknown = flaggedDocumentIds.filter((id) => !ownedIds.has(id));
      if (unknown.length) {
        throw new BadRequestError(`requestedDocs contains document(s) not on this KYC case: ${unknown.join(", ")}`);
      }
    }

    if (input.decision === "approve") {
      // Section 3 — the approval safety net, on the data as it stands under the lock. Only "approve" is ever checked against it.
      const blockers = await getApprovalBlockers(kycId, tx);
      if (blockers.length > 0) throw new ValidationError({ blockers });

      // Section 5 — judged on the current risk rule (kyc/risk.ts): a High-risk case needs a written internal justification, separate from
      // `notes`, and two people.
      await recomputeSuggestedRiskLevel(tx, kycId);
      const { riskLevel } = await tx.kycProfile.findUniqueOrThrow({ where: { id: kycId }, select: { riskLevel: true } });
      if (riskLevel === RiskLevel.high) {
        if (!input.highRiskJustification) {
          throw new BadRequestError("A written internal justification is required to approve a High-risk case (highRiskJustification)");
        }
        const raised = await raiseHighRiskApprovalInTx(tx, kyc, reviewer, { notes: input.notes, highRiskJustification: input.highRiskJustification }, meta);
        return {
          status: raised.dto.status === "approved" ? ("approved" as const) : ("awaiting_second_approval" as const),
          approvalRequestId: raised.dto.id as string,
          notificationIds: raised.notificationIds,
          afterCommit: raised.afterCommit,
        };
      }

      const notificationIds = await finalizeApprovalInTx(tx, kyc, {
        reviewerId: reviewer.id,
        notes: input.notes,
        highRiskJustification: input.highRiskJustification ?? null,
        ip: meta.ip,
      });
      return { status: "approved" as const, approvalRequestId: null, notificationIds, afterCommit: undefined };
    }

    // Reject or ask for more information: a pending second approval no longer describes the case.
    await returnToUnderReviewInTx(tx, kyc, "A decision was made on the case while it waited for its second approval.", reviewer.id);
    const now = new Date();
    const status = input.decision === "reject" ? ("rejected" as const) : ("more_info_requested" as const);
    await tx.kycReview.create({
      data: {
        kycProfileId: kycId,
        reviewer: reviewer.id,
        decision: input.decision,
        notes: input.notes,
        requestedDocs: input.requestedDocs as Prisma.InputJsonValue | undefined,
        highRiskJustification: null,
        createdAt: now,
      },
    });
    await tx.kycProfile.update({
      where: { id: kycId },
      data: { status, lastReviewedAt: now, reviewedBy: reviewer.id, notes: input.notes, pendingApprovalRequestId: null, updatedAt: now },
    });
    await tx.investorProfile.update({ where: { id: kyc.investorId }, data: { kycStatus: status, updatedAt: now } });
    for (const rd of input.requestedDocs ?? []) {
      await tx.kycDocument.update({ where: { id: rd.documentId }, data: { status: "rejected", rejectionReason: rd.reason ?? "More information requested" } });
    }

    await auditLog(tx, {
      actor: reviewer.id,
      action: "kyc_decision",
      entity: "kyc_profile",
      entityId: kycId,
      details: { decision: input.decision, notes: input.notes, flaggedDocumentIds },
      ip: meta.ip ?? undefined,
    });

    // Investor notification — same transaction as the decision itself. Never carries `input.notes` or any other case data
    // (notifications/templates.ts).
    const { notificationIds } = await notify(tx, {
      type: input.decision === "reject" ? "kyc.rejected" : "kyc.more_info_requested",
      userId: kyc.investor.userId,
      payload: { kycId },
    });
    return { status, approvalRequestId: null, notificationIds, afterCommit: undefined };
  });

  await enqueueDispatch(result.notificationIds);
  await runAfterCommit(result.afterCommit);
  return { status: result.status, approvalRequestId: result.approvalRequestId };
}

// C5 — manual per-document status update. Ownership-checked: the document must actually belong to this kycId. Runs under the case lock; a
// status change takes a case waiting for its second approver back to under review. A verify or an expiry date that leaves a verified
// document already expired is saved, and answered with a warning (an expired identity or company document also blocks approval).
/** The replacing document named for a person ("Passport, uploaded 28 October 2026"); null while the document is current. */
function supersededTitleOf(doc: { supersededById: string | null }, documents: { id: string; documentType: KycDocument["documentType"]; uploadedAt: Date }[]): string | null {
  const newer = doc.supersededById ? documents.find((d) => d.id === doc.supersededById) : undefined;
  return newer ? documentTitle(newer) : null;
}

export async function updateDocumentStatus(
  kycId: string,
  documentId: string,
  reviewerId: string,
  input: UpdateDocumentStatusInput,
  meta: RequestMeta = {},
) {
  const now = new Date();
  const notificationIds: string[] = [];

  const document = await prisma.$transaction(async (tx) => {
    const kyc = await lockKycCase(tx, kycId);
    // Locked, so a concurrent update can't slip between the read and the write (the audit's old values are the real ones).
    await tx.$queryRaw`SELECT id FROM kyc_documents WHERE id = ${documentId}::uuid AND kyc_profile_id = ${kycId}::uuid FOR UPDATE`;
    const existing = await tx.kycDocument.findFirst({ where: { id: documentId, kycProfileId: kycId } });
    if (!existing) throw new NotFoundError("Document");

    // An expiry date belongs to a verified document only: one this request verifies, or one already verified (a correction).
    const newExpiry = input.expiryDate === undefined ? undefined : input.expiryDate === null ? null : new Date(`${input.expiryDate}T00:00:00.000Z`);
    if (newExpiry !== undefined && input.status === undefined && existing.status !== "verified") {
      throw new ConflictError("An expiry date can be recorded only on a verified document. Verify the document first, or in the same request.");
    }
    const oldExpiryDay = existing.expiryDate ? existing.expiryDate.toISOString().slice(0, 10) : null;
    const newExpiryDay = newExpiry === undefined ? oldExpiryDay : newExpiry === null ? null : newExpiry.toISOString().slice(0, 10);
    const expiryChanged = newExpiryDay !== oldExpiryDay;

    const data: Prisma.KycDocumentUpdateInput = {};
    if (input.status === "verified") Object.assign(data, { status: "verified", verifiedAt: now });
    else if (input.status === "rejected") Object.assign(data, { status: "rejected", rejectionReason: input.rejectionReason });
    if (expiryChanged) data.expiryDate = newExpiry;
    const updated = Object.keys(data).length > 0 ? await tx.kycDocument.update({ where: { id: documentId }, data }) : existing;

    if (input.status !== undefined) {
      if (input.status !== existing.status) {
        await returnToUnderReviewInTx(tx, kyc, "A document on the case changed while it waited for its second approval.");
        // The document a document request is waiting on: verified fulfils it (superseding the one it replaces), rejected reopens it.
        notificationIds.push(
          ...(await applyDocumentDecisionInTx(tx, {
            kycId,
            investorUserId: kyc.investor.userId,
            documentId,
            decision: input.status,
            rejectionReason: input.rejectionReason,
            actorId: reviewerId,
            ip: meta.ip ?? undefined,
          })),
        );
      }
      await auditLog(tx, {
        actor: reviewerId,
        action: "document_status_update",
        entity: "kyc_document",
        entityId: documentId,
        details: { oldStatus: existing.status, newStatus: input.status },
        ip: meta.ip ?? undefined,
      });
    }
    if (expiryChanged) {
      await auditLog(tx, {
        actor: reviewerId,
        action: "kyc_document_expiry_date_changed",
        entity: "kyc_document",
        entityId: documentId,
        details: { kycProfileId: kycId, oldExpiryDate: oldExpiryDay, newExpiryDate: newExpiryDay },
        ip: meta.ip ?? undefined,
      });
    }

    return updated;
  });
  await enqueueDispatch(notificationIds);

  const warnings: { code: "DOCUMENT_ALREADY_EXPIRED"; message: string }[] = [];
  const days = daysUntilExpiry(document.expiryDate);
  if ((input.expiryDate || input.status === "verified") && document.status === "verified" && days !== null && days <= 0) {
    warnings.push({
      code: "DOCUMENT_ALREADY_EXPIRED",
      message: days === 0
        ? "This document expires today, so it already counts as expired. Ask the investor for a current one."
        : "The expiry date saved for this document has already passed. Ask the investor for a current one.",
    });
  }
  const newer = document.supersededById
    ? await prisma.kycDocument.findUnique({ where: { id: document.supersededById }, select: { id: true, documentType: true, uploadedAt: true } })
    : null;
  return { document: { ...withExpiryState(document), supersededByTitle: newer ? documentTitle(newer) : null }, warnings };
}
