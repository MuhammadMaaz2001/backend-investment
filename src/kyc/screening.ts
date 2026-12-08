import { prisma } from "../lib/prisma";
import { expiredDocumentBlockers } from "./documentExpiry";
import { KycRescreenReason, Prisma, ScreeningResultValue, ScreeningSubjectType, ScreeningType } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

// Every screening type a required subject must have at least one recorded result for
// (section 1/3) — adverse_media is not required, but if recorded it's still subject to the
// "no potential_match anywhere" block rule below.
export const REQUIRED_SCREENING_TYPES: ScreeningType[] = [ScreeningType.sanctions, ScreeningType.pep];

export interface RequiredSubject {
  subjectType: ScreeningSubjectType;
  subjectId: string | null;
  label: string;
}

export interface EffectiveScreening {
  subjectType: ScreeningSubjectType;
  subjectId: string | null;
  screeningType: ScreeningType;
  result: ScreeningResultValue;
  screeningResultId: string;
  createdAt: Date;
}

export interface ApprovalBlocker {
  subjectType: ScreeningSubjectType;
  subjectId: string | null;
  subjectLabel: string;
  /** The screening concerned; null for a document blocker. */
  screeningType: ScreeningType | null;
  reason: "missing_screening" | "potential_match" | "sanctions_confirmed_match" | "rescreen_required" | "document_expired";
  /** document_expired only: the document, and a sentence naming it and whose it is (kyc/documentExpiry.ts). */
  documentId?: string;
  message?: string;
}

export interface RescreenFlagRow {
  id: string;
  subjectType: ScreeningSubjectType;
  subjectId: string | null;
  reason: KycRescreenReason;
  fields: string[];
  screeningResultId: string | null;
  createdAt: Date;
}

type ScreeningRow = { id: string; subjectType: ScreeningSubjectType; subjectId: string | null; screeningType: ScreeningType; result: ScreeningResultValue; createdAt: Date };

/**
 * The re-screen flags still waiting (kyc_rescreen_flags, kyc/rescreen.ts): a flag is satisfied once its person has BOTH a sanctions and a PEP
 * screening recorded after it. Flags are never cleared, so this is the one place "is it still waiting" is decided. A changed result does not
 * satisfy one (a change keeps its row's date): only a new screening does.
 */
export function pendingRescreenFlags<T extends RescreenFlagRow>(flags: T[], rows: ScreeningRow[]): T[] {
  const screenedAfter = (flag: RescreenFlagRow, type: ScreeningType) =>
    rows.some((r) => r.subjectType === flag.subjectType && (r.subjectId ?? null) === (flag.subjectId ?? null) && r.screeningType === type && r.createdAt > flag.createdAt);
  return flags.filter((f) => !(screenedAfter(f, ScreeningType.sanctions) && screenedAfter(f, ScreeningType.pep)));
}

export async function listPendingRescreenFlags(db: Db, kycProfileId: string) {
  const [flags, rows] = await Promise.all([
    db.kycRescreenFlag.findMany({ where: { kycProfileId }, orderBy: { createdAt: "asc" } }),
    db.screeningResult.findMany({ where: { kycProfileId } }),
  ]);
  return pendingRescreenFlags(flags, rows);
}

// Every subject screening must cover for this case, per section 1: the applicant always;
// every director and UBO in the business branch; every beneficial owner when the investor is
// acting on behalf of someone. Built from data already on hand wherever possible — callers
// that already have the full profile loaded (e.g. C2) should build this from that same data
// rather than re-querying; this function is for callers that only have the id (C3/C4).
export async function getRequiredSubjects(kycProfileId: string, db: Db = prisma): Promise<RequiredSubject[]> {
  const profile = await db.kycProfile.findUniqueOrThrow({
    where: { id: kycProfileId },
    include: {
      investor: true,
      companyKyc: { include: { directors: true, uboRecords: true } },
      beneficialOwners: true,
    },
  });
  return buildRequiredSubjects(profile);
}

// Shared with getRequiredSubjects above — split out so callers that already have this shape
// loaded (adminService.getCase) don't need a second round trip.
export function buildRequiredSubjects(profile: {
  investor: { fullName: string };
  actingOnBehalf: boolean;
  companyKyc: { directors: { id: string; fullName: string }[]; uboRecords: { id: string; fullName: string }[] } | null;
  beneficialOwners: { id: string; fullName: string }[];
}): RequiredSubject[] {
  const subjects: RequiredSubject[] = [
    { subjectType: ScreeningSubjectType.applicant, subjectId: null, label: profile.investor.fullName },
  ];

  if (profile.companyKyc) {
    for (const director of profile.companyKyc.directors) {
      subjects.push({ subjectType: ScreeningSubjectType.director, subjectId: director.id, label: director.fullName });
    }
    for (const ubo of profile.companyKyc.uboRecords) {
      subjects.push({ subjectType: ScreeningSubjectType.ubo, subjectId: ubo.id, label: ubo.fullName });
    }
  }

  if (profile.actingOnBehalf) {
    for (const bo of profile.beneficialOwners) {
      subjects.push({
        subjectType: ScreeningSubjectType.beneficial_owner,
        subjectId: bo.id,
        label: bo.fullName,
      });
    }
  }

  return subjects;
}

function effectiveKey(subjectType: ScreeningSubjectType, subjectId: string | null, screeningType: ScreeningType) {
  return `${subjectType}:${subjectId ?? ""}:${screeningType}`;
}

// For each (subjectType, subjectId, screeningType), the most recently created row is the
// effective one (section 1) — regardless of how many rows accumulate over re-screening.
// A "change" (C3b) updates a row's `result` in place rather than inserting a new row, which
// keeps this exact same recency rule correct without any special-casing.
export function computeEffectiveScreenings(
  rows: { id: string; subjectType: ScreeningSubjectType; subjectId: string | null; screeningType: ScreeningType; result: ScreeningResultValue; createdAt: Date }[],
): Map<string, EffectiveScreening> {
  const map = new Map<string, EffectiveScreening>();
  for (const row of rows) {
    const key = effectiveKey(row.subjectType, row.subjectId, row.screeningType);
    const existing = map.get(key);
    if (!existing || row.createdAt > existing.createdAt) {
      map.set(key, {
        subjectType: row.subjectType,
        subjectId: row.subjectId,
        screeningType: row.screeningType,
        result: row.result,
        screeningResultId: row.id,
        createdAt: row.createdAt,
      });
    }
  }
  return map;
}

// Section 3 — the approval safety net. Returns every specific reason approval is currently
// blocked, so the caller (C4) can refuse with exact subjects/reasons, the same way B9 returns
// `missing[]`. Empty array means approval is not blocked by any of these rules. An expired
// identity or company document blocks too (kyc/documentExpiry.ts).
export async function getApprovalBlockers(kycProfileId: string, db: Db = prisma): Promise<ApprovalBlocker[]> {
  const requiredSubjects = await getRequiredSubjects(kycProfileId, db);
  const [rows, flags, documents] = await Promise.all([
    db.screeningResult.findMany({ where: { kycProfileId } }),
    db.kycRescreenFlag.findMany({ where: { kycProfileId } }),
    db.kycDocument.findMany({ where: { kycProfileId } }),
  ]);
  return [...computeApprovalBlockers(requiredSubjects, rows, flags), ...expiredDocumentBlockers(documents, requiredSubjects)];
}

export function computeApprovalBlockers(
  requiredSubjects: RequiredSubject[],
  rows: ScreeningRow[],
  rescreenFlags: RescreenFlagRow[] = [],
): ApprovalBlocker[] {
  const effectiveMap = computeEffectiveScreenings(rows);
  const labelByKey = new Map(requiredSubjects.map((s) => [`${s.subjectType}:${s.subjectId ?? ""}`, s.label]));
  const labelFor = (subjectType: ScreeningSubjectType, subjectId: string | null) =>
    labelByKey.get(`${subjectType}:${subjectId ?? ""}`) ?? subjectType;

  const blockers: ApprovalBlocker[] = [];

  // Rule 1 (sanctions confirmed_match) + rule 2 (potential_match on any type, any subject).
  for (const eff of effectiveMap.values()) {
    if (eff.result === ScreeningResultValue.potential_match) {
      blockers.push({
        subjectType: eff.subjectType,
        subjectId: eff.subjectId,
        subjectLabel: labelFor(eff.subjectType, eff.subjectId),
        screeningType: eff.screeningType,
        reason: "potential_match",
      });
    } else if (eff.result === ScreeningResultValue.confirmed_match && eff.screeningType === ScreeningType.sanctions) {
      blockers.push({
        subjectType: eff.subjectType,
        subjectId: eff.subjectId,
        subjectLabel: labelFor(eff.subjectType, eff.subjectId),
        screeningType: eff.screeningType,
        reason: "sanctions_confirmed_match",
      });
    }
  }

  // Rule 3 — every required subject must have at least a sanctions and a PEP result recorded.
  for (const subject of requiredSubjects) {
    for (const screeningType of REQUIRED_SCREENING_TYPES) {
      if (!effectiveMap.has(effectiveKey(subject.subjectType, subject.subjectId, screeningType))) {
        blockers.push({
          subjectType: subject.subjectType,
          subjectId: subject.subjectId,
          subjectLabel: subject.label,
          screeningType,
          reason: "missing_screening",
        });
      }
    }
  }

  // Rule 4 — a person flagged for re-screening (a corrected name or identity detail, or a confirmed match after approval) needs a sanctions
  // and a PEP screening recorded after the flag. One blocker per screening type still missing, per person.
  const seen = new Set<string>();
  for (const flag of pendingRescreenFlags(rescreenFlags, rows)) {
    for (const screeningType of REQUIRED_SCREENING_TYPES) {
      const screenedAfter = rows.some((r) => r.subjectType === flag.subjectType && (r.subjectId ?? null) === (flag.subjectId ?? null) && r.screeningType === screeningType && r.createdAt > flag.createdAt);
      const key = `${effectiveKey(flag.subjectType, flag.subjectId, screeningType)}`;
      if (screenedAfter || seen.has(key)) continue;
      seen.add(key);
      blockers.push({
        subjectType: flag.subjectType,
        subjectId: flag.subjectId,
        subjectLabel: labelFor(flag.subjectType, flag.subjectId),
        screeningType,
        reason: "rescreen_required",
      });
    }
  }

  return blockers;
}
