import { KycDocCategory, KycDocOwnerType, KycDocumentType, ScreeningSubjectType } from "../generated/prisma/client";
import type { KycDocumentStatus } from "../generated/prisma/client";
import { KYC_DOCUMENT_EXPIRY_ALERT_DAYS } from "../config/constants";
import { addDaysUtc, todayUtc } from "../commissions/dates";
import type { ApprovalBlocker, RequiredSubject } from "./screening";

/**
 * What "a document expiring" means, shared by the daily alert pass (kyc/expiryAlerts.ts), the compliance queue's `documentsExpiring`
 * filter (kyc/adminService.ts) and the KYC report's "Documents expiring" sheet, so the alert and the lists it points to agree: an identity
 * or company document, not rejected and not superseded (a fulfilled document request replaced it, kyc/documentRequests.ts), whose expiry
 * date is at most KYC_DOCUMENT_EXPIRY_ALERT_DAYS away (an expired one included).
 *
 * A document is EXPIRED on its expiry date itself (as the alerts count it). The same rule gives the admin document views their
 * `expired`/`daysUntilExpiry` and makes an expired identity or company document an approval blocker.
 */
export const EXPIRY_ALERT_CATEGORIES: KycDocCategory[] = [KycDocCategory.identity, KycDocCategory.company];

/** Whether a document's expiry counts at all (before its date is looked at): an identity or company document, not rejected, not superseded. */
export function countsForExpiry(d: { category: KycDocCategory; status: KycDocumentStatus; supersededById: string | null }): boolean {
  return EXPIRY_ALERT_CATEGORIES.includes(d.category) && d.status !== "rejected" && d.supersededById === null;
}

/** The same rule as a Prisma filter on kyc_documents (the alert pass and the report read with it). */
export const COUNTS_FOR_EXPIRY_WHERE = { status: { not: "rejected" }, category: { in: EXPIRY_ALERT_CATEGORIES }, supersededById: null } as const;

/** The last expiry date the window covers on `today` (a UTC midnight). */
export const expiryWindowEnd = (today: Date): Date => addDaysUtc(today, KYC_DOCUMENT_EXPIRY_ALERT_DAYS);

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from `today` (a UTC midnight) to the expiry date: 0 on the day itself, negative once it has passed; null without a date. */
export function daysUntilExpiry(expiryDate: Date | null, today: Date = todayUtc()): number | null {
  return expiryDate ? Math.round((expiryDate.getTime() - today.getTime()) / DAY_MS) : null;
}

export function isExpired(expiryDate: Date | null, today: Date = todayUtc()): boolean {
  const days = daysUntilExpiry(expiryDate, today);
  return days !== null && days <= 0;
}

/** A document row as an admin reads it: the stored row plus whether it has expired and how many days are left. */
export function withExpiryState<T extends { expiryDate: Date | null }>(doc: T, today: Date = todayUtc()): T & { expired: boolean; daysUntilExpiry: number | null } {
  return { ...doc, expired: isExpired(doc.expiryDate, today), daysUntilExpiry: daysUntilExpiry(doc.expiryDate, today) };
}

const DOCUMENT_NAMES: Record<KycDocumentType, string> = {
  passport: "passport",
  national_id: "national ID",
  driving_license: "driving licence",
  proof_of_address: "proof of address",
  company_reg_cert: "company registration certificate",
  trade_license: "trade licence",
  moa_aoa: "memorandum and articles of association",
  bank_statement: "bank statement",
  tax_certificate: "tax certificate",
  financial_statements: "financial statements",
  board_resolution: "board resolution",
  power_of_attorney: "power of attorney",
  cap_table: "capitalisation table",
  ubo_declaration: "UBO declaration",
  salary_slip: "salary slip",
  property_deed: "property deed",
  inheritance_doc: "inheritance document",
  fatca_crs: "FATCA/CRS form",
};

const ROLE_WORDS: Partial<Record<KycDocOwnerType, string>> = {
  director: "director",
  ubo: "ultimate beneficial owner",
  beneficial_owner: "beneficial owner",
};

const longDate = (d: Date): string => d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** A document as a person names it: "Passport, uploaded 28 October 2026" (an admin's `supersededByTitle`). */
export function documentTitle(doc: { documentType: KycDocumentType; uploadedAt: Date }): string {
  const name = DOCUMENT_NAMES[doc.documentType];
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}, uploaded ${longDate(doc.uploadedAt)}`;
}

export interface ExpiryCheckedDocument {
  id: string;
  documentType: KycDocumentType;
  category: KycDocCategory;
  ownerType: KycDocOwnerType;
  ownerId: string;
  status: KycDocumentStatus;
  expiryDate: Date | null;
  supersededById: string | null;
}

/**
 * The approval blockers for expired documents: one per identity or company document (not rejected, not superseded) whose expiry date has been reached,
 * naming the document and whose it is. A company's own document is filed under the applicant (the company is the applicant).
 */
export function expiredDocumentBlockers(documents: ExpiryCheckedDocument[], requiredSubjects: RequiredSubject[], today: Date = todayUtc()): ApprovalBlocker[] {
  const labelOf = (type: ScreeningSubjectType, id: string | null) => requiredSubjects.find((s) => s.subjectType === type && (s.subjectId ?? null) === id)?.label ?? "";
  return documents
    .filter((d) => countsForExpiry(d) && isExpired(d.expiryDate, today))
    .sort((a, b) => a.expiryDate!.getTime() - b.expiryDate!.getTime() || a.id.localeCompare(b.id))
    .map((d) => {
      const person = d.ownerType === "director" || d.ownerType === "ubo" || d.ownerType === "beneficial_owner";
      const subjectType: ScreeningSubjectType = person ? (d.ownerType as ScreeningSubjectType) : ScreeningSubjectType.applicant;
      const subjectId = person ? d.ownerId : null;
      const label = labelOf(subjectType, subjectId);
      const whose =
        d.ownerType === "company" ? "The company's" : person ? `The ${ROLE_WORDS[d.ownerType]}${label ? ` ${label}` : ""}'s` : label ? `${label}'s` : "The applicant's";
      const when = daysUntilExpiry(d.expiryDate, today) === 0 ? "expires today" : `expired on ${longDate(d.expiryDate!)}`;
      return {
        subjectType,
        subjectId,
        subjectLabel: label,
        screeningType: null,
        reason: "document_expired" as const,
        documentId: d.id,
        message: `${whose} ${DOCUMENT_NAMES[d.documentType]} ${when}. Ask for a current one before approving.`,
      };
    });
}
