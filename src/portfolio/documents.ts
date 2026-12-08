import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { DOCUMENT_DOWNLOAD_EXPIRY_SECONDS } from "../config/constants";
import { getPresignedGetUrl, headObject } from "../lib/s3";
import { resolveOwnInvestorProfile } from "../investors/service";
import { isoDay } from "../payouts/cadence";
import { VISIBLE_WITHDRAWAL_CONFIRMATION } from "../statements/investorDocuments";
import { statementWindowNumbers } from "../statements/windows";
import { BRAND } from "../config/brand";

/**
 * The investor's documents: the signed agreement of each investment (the stamped PDF) with its signing certificate as a second
 * download on the same row (`signingCertificateId`), the optional countersigned scan an administrator uploaded, the investment
 * confirmation of each activated investment, the payout advice of each paid payout, the withdrawal confirmation of each paid withdrawal,
 * the maturity statement, the account statements the investor asked for, their monthly statements and the quarterly and annual statements
 * of each investment. A monthly, quarterly or annual statement is listed only once its batch has been APPROVED, and a corrected one is listed
 * in place of the statement it replaces (which is kept, but is no longer the investor's to see); a withdrawal confirmation only while its
 * payment stands (the bank returning it hides it). Listing returns no
 * file location. A download is a link that works for one minute, made only after the document is found among the caller's OWN: any id
 * that is not theirs is a 404, never a 403.
 */

export const DOCUMENT_KINDS = [
  "agreement",
  "countersigned_agreement",
  "payout_advice",
  "statement",
  "maturity_statement",
  "monthly_statement",
  "quarterly_statement",
  "annual_statement",
  "investment_certificate",
  "withdrawal_confirmation",
  "signing_certificate",
] as const;

/** A batched statement the investor may see: its batch is approved, and no approved correction has replaced it. */
const visibleBatched = { batch: { is: { status: "approved" as const } }, correctedBy: { none: { batch: { is: { status: "approved" as const } } } } };
const visibleMonthlyStatement = { kind: "monthly" as const, ...visibleBatched };
const visiblePeriodicStatement = { kind: { in: ["quarterly" as const, "annual" as const] }, ...visibleBatched };
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export interface DocumentItem {
  kind: DocumentKind;
  id: string;
  title: string;
  investmentId: string | null;
  internalRef: string | null;
  /** The day the document is dated: signed, uploaded, paid or generated. */
  date: string;
  /** The days a payout advice or statement covers; null for an agreement. */
  periodStart: string | null;
  periodEnd: string | null;
  /** True for a monthly, quarterly or annual statement that corrects one issued earlier; false for everything else. */
  corrected: boolean;
  /** For a corrected statement, the day the statement it replaces was issued (the day printed on it); null otherwise. */
  replacesIssuedOn: string | null;
  /** On a signed agreement, its signing certificate (downloaded as kind `signing_certificate`) once it has been written; null otherwise. */
  signingCertificateId: string | null;
  /** A quarterly statement: its quarter within the investment year (1-4); an annual statement: its year (1, 2 ...). Null for everything else. */
  periodNumber: number | null;
  /** A quarterly statement: the investment year it falls in. Null for everything else, an annual statement included. */
  yearNumber: number | null;
}

const NOT_A_CORRECTION = { corrected: false, replacesIssuedOn: null, signingCertificateId: null, periodNumber: null, yearNumber: null } as const;

/** The kinds of `statements` row listed one per row, and what each is called. */
const LISTED_STATEMENT_KINDS = {
  payout_advice: { kind: "payout_advice", title: "Payout advice" },
  transaction_ledger: { kind: "statement", title: "Account statement" },
  maturity: { kind: "maturity_statement", title: "Maturity statement" },
  investment_certificate: { kind: "investment_certificate", title: "Investment confirmation" },
  withdrawal_confirmation: { kind: "withdrawal_confirmation", title: "Withdrawal confirmation" },
} as const satisfies Record<string, { kind: DocumentKind; title: string }>;

/** The statements issued in approved batches, and what each is called. */
const BATCHED_STATEMENT_KINDS = {
  monthly: { kind: "monthly_statement", title: "Monthly statement" },
  quarterly: { kind: "quarterly_statement", title: "Quarterly statement" },
  annual: { kind: "annual_statement", title: "Annual statement" },
} as const satisfies Record<string, { kind: DocumentKind; title: string }>;

export async function listDocuments(userId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investments = await prisma.investment.findMany({ where: { investorId: investor.id }, select: { id: true, internalRef: true, startDate: true } });
  const startOf = new Map(investments.map((i) => [i.id, i.startDate]));
  const refOf = new Map(investments.map((i) => [i.id, i.internalRef]));
  const investmentIds = investments.map((i) => i.id);
  const items: (DocumentItem & { sort: number })[] = [];
  const add = (item: DocumentItem, at: Date) => items.push({ ...item, sort: at.getTime() });

  const envelopes = await prisma.esignEnvelope.findMany({
    where: { investmentId: { in: investmentIds }, status: "completed", finalPdfUrl: { not: null } },
    select: { id: true, investmentId: true, completedDate: true, createdAt: true, template: { select: { displayName: true } } },
  });
  const certificates = await prisma.statement.findMany({ where: { investorId: investor.id, kind: "signing_certificate", envelopeId: { in: envelopes.map((e) => e.id) } }, select: { id: true, envelopeId: true } });
  const certificateOf = new Map(certificates.map((c) => [c.envelopeId, c.id]));
  for (const e of envelopes) {
    const at = e.completedDate ?? e.createdAt;
    add(
      { kind: "agreement", id: e.id, title: e.template.displayName ?? "Signed investment agreement", investmentId: e.investmentId, internalRef: refOf.get(e.investmentId!) ?? null, date: isoDay(at), periodStart: null, periodEnd: null, ...NOT_A_CORRECTION, signingCertificateId: certificateOf.get(e.id) ?? null },
      at,
    );
  }

  const scans = await prisma.document.findMany({ where: { investmentId: { in: investmentIds }, userId, type: "agreement", signed: true } });
  for (const d of scans) {
    add({ kind: "countersigned_agreement", id: d.id, title: "Countersigned investment agreement", investmentId: d.investmentId, internalRef: d.investmentId ? (refOf.get(d.investmentId) ?? null) : null, date: isoDay(d.createdAt), periodStart: null, periodEnd: null, ...NOT_A_CORRECTION }, d.createdAt);
  }

  const statements = await prisma.statement.findMany({
    where: { investorId: investor.id, OR: [{ kind: { in: ["payout_advice", "transaction_ledger", "maturity", "investment_certificate"] } }, VISIBLE_WITHDRAWAL_CONFIRMATION] },
  });
  for (const s of statements) {
    const listed = LISTED_STATEMENT_KINDS[s.kind as keyof typeof LISTED_STATEMENT_KINDS];
    add(
      {
        kind: listed.kind,
        id: s.id,
        title: listed.title,
        investmentId: s.investmentId,
        internalRef: s.investmentId ? (refOf.get(s.investmentId) ?? null) : null,
        date: isoDay(s.generatedAt),
        periodStart: s.periodStart ? isoDay(s.periodStart) : null,
        periodEnd: s.periodEnd ? isoDay(s.periodEnd) : null,
        ...NOT_A_CORRECTION,
      },
      s.generatedAt,
    );
  }

  const batched = await prisma.statement.findMany({
    where: { investorId: investor.id, OR: [visibleMonthlyStatement, visiblePeriodicStatement] },
    include: { batch: { select: { publishedAt: true } }, supersedes: { select: { investorId: true, generatedAt: true, batch: { select: { publishedAt: true } } } } },
  });
  for (const s of batched) {
    const at = s.batch?.publishedAt ?? s.generatedAt;
    // The day the replaced statement was issued: the same day it was listed with, and the one the corrected PDF prints (statements/batches.ts).
    const replaced = s.supersedes && s.supersedes.investorId === investor.id ? s.supersedes : null;
    const listed = BATCHED_STATEMENT_KINDS[s.kind as keyof typeof BATCHED_STATEMENT_KINDS];
    add(
      {
        kind: listed.kind,
        id: s.id,
        title: s.version > 1 ? `${listed.title} (corrected)` : listed.title,
        investmentId: s.investmentId,
        internalRef: s.investmentId ? (refOf.get(s.investmentId) ?? null) : null,
        date: isoDay(at),
        periodStart: s.periodStart ? isoDay(s.periodStart) : null,
        periodEnd: s.periodEnd ? isoDay(s.periodEnd) : null,
        corrected: s.supersedesId !== null,
        replacesIssuedOn: replaced ? isoDay(replaced.batch?.publishedAt ?? replaced.generatedAt) : null,
        signingCertificateId: null,
        ...statementWindowNumbers(s, s.investmentId ? startOf.get(s.investmentId) : null),
      },
      at,
    );
  }

  items.sort((a, b) => b.sort - a.sort || (a.id < b.id ? 1 : -1));
  return { documents: items.map(({ sort: _sort, ...item }) => item) };
}

export interface DownloadLink {
  url: string;
  filename: string;
  expiresInSeconds: number;
}

async function link(key: string, filename: string, contentType = "application/pdf"): Promise<DownloadLink> {
  const url = await getPresignedGetUrl(key, DOCUMENT_DOWNLOAD_EXPIRY_SECONDS, { filename, contentType });
  return { url, filename, expiresInSeconds: DOCUMENT_DOWNLOAD_EXPIRY_SECONDS };
}

const SCAN_EXTENSIONS: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };

/** What the stored scan is, from the content type recorded when it was verified at upload; a PDF when that cannot be read. */
async function scanContentType(key: string): Promise<string> {
  const head = await headObject(key).catch(() => null);
  const type = (head?.contentType ?? "").split(";")[0].trim().toLowerCase();
  return type in SCAN_EXTENSIONS ? type : "application/pdf";
}

export async function getDocumentDownload(userId: string, kind: DocumentKind, id: string): Promise<DownloadLink> {
  const investor = await resolveOwnInvestorProfile(userId);

  if (kind === "agreement") {
    const envelope = await prisma.esignEnvelope.findFirst({
      where: { id, status: "completed", finalPdfUrl: { not: null }, investment: { investorId: investor.id } },
      select: { finalPdfUrl: true, investment: { select: { internalRef: true } } },
    });
    if (!envelope?.finalPdfUrl) throw new NotFoundError("Document");
    return link(envelope.finalPdfUrl, `${BRAND.fileName}-agreement-${envelope.investment!.internalRef}.pdf`);
  }

  if (kind === "countersigned_agreement") {
    const scan = await prisma.document.findFirst({
      where: { id, userId, type: "agreement", signed: true, investment: { investorId: investor.id } },
      select: { url: true, investment: { select: { internalRef: true } } },
    });
    if (!scan) throw new NotFoundError("Document");
    // The scan may be a photograph (JPEG/PNG) as well as a PDF: served as what it really is, named to match.
    const type = await scanContentType(scan.url);
    return link(scan.url, `${BRAND.fileName}-countersigned-agreement-${scan.investment?.internalRef ?? "investment"}.${SCAN_EXTENSIONS[type]}`, type);
  }

  if (kind === "monthly_statement") {
    const monthly = await prisma.statement.findFirst({ where: { id, investorId: investor.id, ...visibleMonthlyStatement }, select: { fileKey: true, periodStart: true, version: true } });
    if (!monthly) throw new NotFoundError("Document");
    return link(monthly.fileKey, `${BRAND.fileName}-monthly-statement-${isoDay(monthly.periodStart!).slice(0, 7)}${monthly.version > 1 ? "-corrected" : ""}.pdf`);
  }

  if (kind === "quarterly_statement" || kind === "annual_statement") {
    const statementKind = kind === "quarterly_statement" ? "quarterly" : "annual";
    const doc = await prisma.statement.findFirst({
      where: { id, investorId: investor.id, ...visibleBatched, kind: statementKind },
      select: { fileKey: true, periodEnd: true, version: true, investment: { select: { internalRef: true } } },
    });
    if (!doc) throw new NotFoundError("Document");
    return link(doc.fileKey, `${BRAND.fileName}-${statementKind}-statement-${doc.investment?.internalRef ?? "investment"}-${isoDay(doc.periodEnd!)}${doc.version > 1 ? "-corrected" : ""}.pdf`);
  }

  if (kind === "investment_certificate" || kind === "withdrawal_confirmation" || kind === "signing_certificate") {
    const doc = await prisma.statement.findFirst({
      where: { id, investorId: investor.id, ...(kind === "withdrawal_confirmation" ? VISIBLE_WITHDRAWAL_CONFIRMATION : { kind }) },
      select: { fileKey: true, periodEnd: true, generatedAt: true, investment: { select: { internalRef: true } } },
    });
    if (!doc) throw new NotFoundError("Document");
    const ref = doc.investment?.internalRef ?? "investment";
    if (kind === "investment_certificate") return link(doc.fileKey, `${BRAND.fileName}-investment-confirmation-${ref}.pdf`);
    if (kind === "signing_certificate") return link(doc.fileKey, `${BRAND.fileName}-signing-certificate-${ref}.pdf`);
    return link(doc.fileKey, `${BRAND.fileName}-withdrawal-confirmation-${ref}-${isoDay(doc.periodEnd ?? doc.generatedAt)}.pdf`);
  }

  const wanted = kind === "payout_advice" ? "payout_advice" : kind === "maturity_statement" ? "maturity" : "transaction_ledger";
  const statement = await prisma.statement.findFirst({
    where: { id, investorId: investor.id, kind: wanted },
    select: { fileKey: true, kind: true, periodStart: true, periodEnd: true, generatedAt: true, investment: { select: { internalRef: true } } },
  });
  if (!statement) throw new NotFoundError("Document");
  if (statement.kind === "maturity") return link(statement.fileKey, `${BRAND.fileName}-maturity-statement-${statement.investment?.internalRef ?? isoDay(statement.periodEnd ?? statement.generatedAt)}.pdf`);
  const name = statement.kind === "payout_advice" ? `${BRAND.fileName}-payout-advice-${statement.investment?.internalRef ?? isoDay(statement.periodEnd ?? statement.generatedAt)}-${isoDay(statement.periodEnd ?? statement.generatedAt)}.pdf` : `${BRAND.fileName}-statement-${isoDay(statement.periodStart ?? statement.generatedAt)}-to-${isoDay(statement.periodEnd ?? statement.generatedAt)}.pdf`;
  return link(statement.fileKey, name);
}
