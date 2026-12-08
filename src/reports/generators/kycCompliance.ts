import type { KycProfileStatus, ScreeningResultValue, ScreeningType } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { resolveActors } from "../../lib/actors";
import { addDays, isoDay } from "../../payouts/cadence";
import { actorName, plainWords, yesNo } from "../labels";
import type { GeneratedReport, ReportPeriod } from "../types";
import { pendingRescreenFlags } from "../../kyc/screening";
import { nameScriptIssuesFor } from "../../kyc/nameScript";
import { expiryWindowEnd, isExpired } from "../../kyc/documentExpiry";

/**
 * KYC/KYB compliance report (compliance admin and super admin only): what was submitted and decided in the period, every case open when the report is
 * read and how long it has waited, screening results and their changes, risk overrides, and documents about to expire. Outcomes only, as values: never
 * a date of birth, an identity, tax or company registration number, an address, a screening match's details, a provider's raw response, a document's
 * file, a review note, a rejection or override reason, the high-risk justification, an income or wealth figure, or a company's bank details.
 */

const OPEN: KycProfileStatus[] = ["submitted", "under_review", "awaiting_second_approval", "more_info_requested"];
const SEVERITY: Record<ScreeningResultValue, number> = { clear: 0, potential_match: 1, confirmed_match: 2 };
const SCREENING_LABEL: Record<ScreeningType, string> = { sanctions: "Sanctions", pep: "PEP", adverse_media: "Adverse media" };
const DAY_MS = 86_400_000;

export async function generateKycCompliance(period: ReportPeriod): Promise<GeneratedReport> {
  const now = new Date();
  const endExclusive = addDays(period.end, 1);
  const within = { gte: period.start, lt: endExclusive };

  const cases = await prisma.kycProfile.findMany({
    where: {
      OR: [{ status: { in: OPEN } }, { events: { some: { createdAt: within } } }, { reviews: { some: { createdAt: within } } }, { submittedAt: within }],
    },
    select: {
      id: true,
      kycType: true,
      status: true,
      currentStep: true,
      countryOfResidence: true,
      nationality: true,
      isPep: true,
      actingOnBehalf: true,
      riskLevel: true,
      suggestedRiskLevel: true,
      riskLevelOverridden: true,
      submittedAt: true,
      approvedAt: true,
      lastReviewedAt: true,
      investor: { select: { fullName: true, investorRfid: true, nationality: true } },
      companyKyc: { select: { companyName: true, directors: { select: { id: true, fullName: true } }, uboRecords: { select: { id: true, fullName: true } } } },
      beneficialOwners: { select: { id: true, fullName: true } },
      sourceOfFunds: { select: { primarySource: true } },
      events: { select: { type: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      reviews: { select: { decision: true, reviewer: true, highRiskJustification: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      screeningResults: {
        select: { subjectType: true, subjectId: true, screeningType: true, provider: true, result: true, reviewedBy: true, reviewedAt: true, createdAt: true, changes: { select: { previousResult: true, changedBy: true, changedAt: true }, orderBy: { changedAt: "asc" } } },
        orderBy: { createdAt: "asc" },
      },
      riskLevelOverrides: { where: { createdAt: within }, select: { suggestedLevel: true, previousLevel: true, newLevel: true, overriddenBy: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      documents: { select: { documentType: true, ownerType: true, status: true, expiryDate: true, supersededById: true } },
      rescreenFlags: { select: { id: true, subjectType: true, subjectId: true, reason: true, fields: true, screeningResultId: true, createdAt: true } },
    },
    orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
  });

  const actors = await resolveActors(prisma, [
    ...cases.flatMap((c) => c.reviews.map((r) => r.reviewer)),
    ...cases.flatMap((c) => c.screeningResults.flatMap((s) => [s.reviewedBy, ...s.changes.map((ch) => ch.changedBy)])),
    ...cases.flatMap((c) => c.riskLevelOverrides.map((o) => o.overriddenBy)),
  ]);
  // Names stored before the Latin-script rule that are not in Latin script: counted per case, never printed.
  const nameIssues = await nameScriptIssuesFor(cases.map((c) => c.id));
  const inPeriod = (d: Date | null | undefined) => Boolean(d && d >= period.start && d < endExclusive);
  const todayStart = new Date(`${isoDay(now)}T00:00:00.000Z`);
  // The "Documents expiring" sheet and its two counts use the window and the "expired" rule of the expiry alerts and the queue filter
  // (kyc/documentExpiry.ts): expired from the expiry date itself, expiring when at most 30 days away. A superseded document (replaced through a
  // fulfilled document request) no longer counts for expiry anywhere: not in the sheet, its counts or a case's earliest expiry.
  const expiryLimit = expiryWindowEnd(todayStart);
  const current = <D extends { supersededById: string | null }>(docs: D[]) => docs.filter((d) => d.supersededById === null);

  const caseRows = cases.map((c) => {
    const subjectName = (type: string, id: string | null) =>
      type === "applicant"
        ? (c.companyKyc?.companyName ?? c.investor.fullName)
        : ([...(c.companyKyc?.directors ?? []), ...(c.companyKyc?.uboRecords ?? []), ...c.beneficialOwners].find((s) => s.id === id)?.fullName ?? "");
    // The latest result per subject and type is the one in force.
    const effective = new Map<string, (typeof c.screeningResults)[number]>();
    for (const s of c.screeningResults) effective.set(`${s.subjectType}:${s.subjectId ?? ""}:${s.screeningType}`, s);
    const worst = (type: ScreeningType) => {
      const results = [...effective.values()].filter((s) => s.screeningType === type);
      if (!results.length) return "Not screened";
      return plainWords(results.reduce((w, s) => (SEVERITY[s.result] > SEVERITY[w] ? s.result : w), "clear" as ScreeningResultValue));
    };
    const screenedSubjects = new Set(c.screeningResults.map((s) => (s.subjectType === "applicant" ? "applicant" : `${s.subjectType}:${s.subjectId}`)));
    const subjects = [
      "applicant",
      ...(c.companyKyc?.directors ?? []).map((d) => `director:${d.id}`),
      ...(c.companyKyc?.uboRecords ?? []).map((u) => `ubo:${u.id}`),
      ...c.beneficialOwners.map((b) => `beneficial_owner:${b.id}`),
    ];
    const submissions = c.events.filter((e) => e.type === "submitted" || e.type === "resubmitted");
    const firstSubmitted = submissions[0]?.createdAt ?? c.submittedAt;
    const lastSubmitted = submissions.at(-1)?.createdAt ?? c.submittedAt;
    const open = OPEN.includes(c.status);
    const expiries = current(c.documents).map((d) => d.expiryDate).filter((d): d is Date => Boolean(d)).sort((a, b) => a.getTime() - b.getTime());
    return {
      c,
      subjectName,
      effective: [...effective.values()],
      row: {
        investor: c.investor.fullName,
        rfid: c.investor.investorRfid ?? "",
        type: plainWords(c.kycType) || "Not yet chosen",
        company: c.companyKyc?.companyName ?? "",
        residence: c.countryOfResidence ?? "",
        nationality: c.nationality ?? c.investor.nationality ?? "",
        status: plainWords(c.status),
        step: plainWords(c.currentStep),
        firstSubmitted,
        lastSubmitted,
        approved: c.approvedAt,
        lastReviewed: c.lastReviewedAt,
        daysOpen: open && lastSubmitted ? Math.floor((now.getTime() - lastSubmitted.getTime()) / DAY_MS) : null,
        rounds: c.reviews.length,
        moreInfo: c.reviews.filter((r) => r.decision === "request_more_info").length,
        risk: plainWords(c.riskLevel),
        suggested: plainWords(c.suggestedRiskLevel),
        overridden: yesNo(c.riskLevelOverridden),
        pep: yesNo(c.isPep),
        onBehalf: yesNo(c.actingOnBehalf),
        sanctions: worst("sanctions"),
        pepScreening: worst("pep"),
        adverseMedia: worst("adverse_media"),
        notScreened: subjects.filter((s) => !screenedSubjects.has(s)).length,
        docsPending: c.documents.filter((d) => d.status === "pending").length,
        docsVerified: c.documents.filter((d) => d.status === "verified").length,
        docsRejected: c.documents.filter((d) => d.status === "rejected").length,
        earliestExpiry: expiries[0] ?? null,
        sourceOfFunds: plainWords(c.sourceOfFunds?.primarySource),
        rescreen: yesNo(pendingRescreenFlags(c.rescreenFlags, c.screeningResults.map((s) => ({ ...s, id: "" }))).length > 0),
        namesNotLatin: nameIssues.get(c.id)?.length ?? 0,
      },
    };
  });

  const reviews = cases.flatMap((c) => c.reviews.filter((r) => inPeriod(r.createdAt)).map((r) => ({ c, r })));
  const openRows = caseRows.filter((x) => OPEN.includes(x.c.status));
  const aged = (min: number, max: number) => openRows.filter((x) => x.row.daysOpen !== null && x.row.daysOpen >= min && x.row.daysOpen <= max).length;
  const allDocs = cases.flatMap((c) => current(c.documents));
  const eventCount = (type: string) => cases.reduce((n, c) => n + c.events.filter((e) => e.type === type && inPeriod(e.createdAt)).length, 0);
  const decided = (decision: string) => reviews.filter((x) => x.r.decision === decision).length;

  const screeningRows = caseRows.flatMap((x) =>
    x.c.screeningResults
      .filter((s) => inPeriod(s.createdAt) || s.changes.some((ch) => inPeriod(ch.changedAt)))
      .map((s) => {
        const change = s.changes.filter((ch) => inPeriod(ch.changedAt)).at(-1);
        return {
          investor: x.row.investor,
          rfid: x.row.rfid,
          subjectType: plainWords(s.subjectType),
          subject: x.subjectName(s.subjectType, s.subjectId),
          screeningType: SCREENING_LABEL[s.screeningType],
          provider: s.provider,
          result: plainWords(s.result),
          previous: change ? plainWords(change.previousResult) : "",
          changedBy: change ? actorName(change.changedBy, actors) : "",
          screenedOn: s.createdAt,
          reviewedOn: s.reviewedAt,
          reviewedBy: actorName(s.reviewedBy, actors),
        };
      }),
  );

  const caseColumns = [
    { header: "Investor", key: "investor", kind: "text" as const, width: 30 },
    { header: "RFID", key: "rfid", kind: "text" as const, width: 18 },
    { header: "Type", key: "type", kind: "text" as const, width: 12 },
    { header: "Company name", key: "company", kind: "text" as const, width: 30 },
    { header: "Country of residence", key: "residence", kind: "text" as const, width: 10 },
    { header: "Nationality", key: "nationality", kind: "text" as const, width: 10 },
    { header: "Status now", key: "status", kind: "text" as const, width: 20 },
    { header: "Step now", key: "step", kind: "text" as const, width: 18 },
    { header: "First submitted", key: "firstSubmitted", kind: "datetime" as const },
    { header: "Last submitted", key: "lastSubmitted", kind: "datetime" as const },
    { header: "Approved on", key: "approved", kind: "datetime" as const },
    { header: "Last reviewed", key: "lastReviewed", kind: "datetime" as const },
    { header: "Days open", key: "daysOpen", kind: "int" as const },
    { header: "Review rounds", key: "rounds", kind: "int" as const },
    { header: "More information asked for", key: "moreInfo", kind: "int" as const },
    { header: "Risk level now", key: "risk", kind: "text" as const, width: 12 },
    { header: "Suggested risk level", key: "suggested", kind: "text" as const, width: 12 },
    { header: "Risk level overridden", key: "overridden", kind: "text" as const, width: 10 },
    { header: "Politically exposed", key: "pep", kind: "text" as const, width: 10 },
    { header: "Acting for someone else", key: "onBehalf", kind: "text" as const, width: 10 },
    { header: "Sanctions screening", key: "sanctions", kind: "text" as const, width: 16 },
    { header: "PEP screening", key: "pepScreening", kind: "text" as const, width: 16 },
    { header: "Adverse media screening", key: "adverseMedia", kind: "text" as const, width: 16 },
    { header: "People not screened", key: "notScreened", kind: "int" as const },
    { header: "Documents pending", key: "docsPending", kind: "int" as const },
    { header: "Documents verified", key: "docsVerified", kind: "int" as const },
    { header: "Documents rejected", key: "docsRejected", kind: "int" as const },
    { header: "Earliest document expiry", key: "earliestExpiry", kind: "date" as const },
    { header: "Main source of funds", key: "sourceOfFunds", kind: "text" as const, width: 18 },
    { header: "Must be screened again", key: "rescreen", kind: "text" as const, width: 10 },
    { header: "Names not in Latin script", key: "namesNotLatin", kind: "int" as const },
  ];

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 66 },
          { header: "Count", key: "count", kind: "int" },
        ],
        rows: [
          { measure: `Period ${isoDay(period.start)} to ${isoDay(period.end)}`, count: null },
          { measure: "Cases submitted in the period", count: eventCount("submitted") },
          { measure: "Cases submitted again in the period", count: eventCount("resubmitted") },
          { measure: "Approved in the period", count: decided("approve") },
          { measure: "Of those, high-risk approvals", count: reviews.filter((x) => x.r.decision === "approve" && x.r.highRiskJustification !== null).length },
          { measure: "Rejected in the period", count: decided("reject") },
          { measure: "More information asked for in the period", count: decided("request_more_info") },
          ...OPEN.map((s) => ({ measure: `Open when this report was read: ${plainWords(s).toLowerCase()}`, count: openRows.filter((x) => x.c.status === s).length })),
          { measure: "Open cases waiting 0 to 7 days since last submitted", count: aged(0, 7) },
          { measure: "Open cases waiting 8 to 30 days", count: aged(8, 30) },
          { measure: "Open cases waiting 31 to 90 days", count: aged(31, 90) },
          { measure: "Open cases waiting more than 90 days", count: aged(91, Number.MAX_SAFE_INTEGER) },
          { measure: "Potential matches in force (not cleared or confirmed)", count: caseRows.reduce((n, x) => n + x.effective.filter((s) => s.result === "potential_match").length, 0) },
          { measure: "Confirmed matches in force", count: caseRows.reduce((n, x) => n + x.effective.filter((s) => s.result === "confirmed_match").length, 0) },
          { measure: "Documents already expired when this report was read", count: allDocs.filter((d) => isExpired(d.expiryDate, todayStart)).length },
          { measure: "Documents expiring within 30 days", count: allDocs.filter((d) => d.expiryDate && !isExpired(d.expiryDate, todayStart) && d.expiryDate <= expiryLimit).length },
        ],
      },
      { name: "Cases", detail: true, columns: caseColumns, rows: caseRows.map((x) => x.row) },
      {
        name: "Decisions",
        columns: [
          { header: "Decided on", key: "date", kind: "datetime" },
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Decision", key: "decision", kind: "text", width: 22 },
          { header: "Reviewer", key: "reviewer", kind: "text", width: 24 },
          { header: "High-risk approval", key: "highRisk", kind: "text", width: 12 },
        ],
        rows: reviews.map(({ c, r }) => ({
          date: r.createdAt,
          investor: c.investor.fullName,
          rfid: c.investor.investorRfid ?? "",
          decision: plainWords(r.decision),
          reviewer: actorName(r.reviewer, actors),
          highRisk: yesNo(r.decision === "approve" && r.highRiskJustification !== null),
        })),
      },
      {
        name: "Screening",
        columns: [
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Person screened", key: "subjectType", kind: "text", width: 16 },
          { header: "Name", key: "subject", kind: "text", width: 28 },
          { header: "Screening", key: "screeningType", kind: "text", width: 14 },
          { header: "Provider", key: "provider", kind: "text", width: 16 },
          { header: "Result now", key: "result", kind: "text", width: 16 },
          { header: "Result before a change in the period", key: "previous", kind: "text", width: 18 },
          { header: "Changed by", key: "changedBy", kind: "text", width: 24 },
          { header: "Screened on", key: "screenedOn", kind: "datetime" },
          { header: "Reviewed on", key: "reviewedOn", kind: "datetime" },
          { header: "Reviewed by", key: "reviewedBy", kind: "text", width: 24 },
        ],
        rows: screeningRows,
      },
      {
        name: "Risk overrides",
        columns: [
          { header: "Overridden on", key: "date", kind: "datetime" },
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Suggested", key: "suggested", kind: "text", width: 12 },
          { header: "Before", key: "previous", kind: "text", width: 12 },
          { header: "After", key: "next", kind: "text", width: 12 },
          { header: "By", key: "by", kind: "text", width: 24 },
        ],
        rows: cases.flatMap((c) =>
          c.riskLevelOverrides.map((o) => ({
            date: o.createdAt,
            investor: c.investor.fullName,
            rfid: c.investor.investorRfid ?? "",
            suggested: plainWords(o.suggestedLevel),
            previous: plainWords(o.previousLevel),
            next: plainWords(o.newLevel),
            by: actorName(o.overriddenBy, actors),
          })),
        ),
      },
      {
        name: "Documents expiring",
        columns: [
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Document", key: "type", kind: "text", width: 26 },
          { header: "Belongs to", key: "owner", kind: "text", width: 18 },
          { header: "Expires on", key: "expiry", kind: "date" },
          { header: "Status now", key: "status", kind: "text", width: 14 },
        ],
        rows: cases
          .flatMap((c) => current(c.documents).filter((d) => d.expiryDate && d.expiryDate <= expiryLimit && d.status !== "rejected").map((d) => ({ c, d })))
          .sort((a, b) => a.d.expiryDate!.getTime() - b.d.expiryDate!.getTime())
          .map(({ c, d }) => ({ investor: c.investor.fullName, rfid: c.investor.investorRfid ?? "", type: plainWords(d.documentType), owner: plainWords(d.ownerType), expiry: d.expiryDate, status: plainWords(d.status) })),
      },
    ],
  };
}
