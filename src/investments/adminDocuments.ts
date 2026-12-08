import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { ForbiddenError, NotFoundError } from "../errors/AppError";
import { DOCUMENT_DOWNLOAD_EXPIRY_SECONDS, PAYMENTS_ADMIN_ROLES } from "../config/constants";
import { getPresignedGetUrl } from "../lib/s3";
import { COMPLIANCE_ROLES } from "../kyc/adminService";
import { isoDay } from "../payouts/cadence";
import { statementWindowNumbers } from "../statements/windows";
import type { Prisma, StatementKind } from "../generated/prisma/client";
import { BRAND } from "../config/brand";

/**
 * The documents written for one investment, as administrators open them: its payout advices, its maturity statement, its investment
 * confirmation, its withdrawal confirmations (also one the bank returned, which its investor no longer sees), the signing certificate
 * of its agreement, and its quarterly and annual statements once their batch is published (also one a correction replaced, which its
 * investor no longer sees). The same files the investor downloads. Each kind has its own roles: the payments roles open them all, and
 * compliance_admin opens the signing certificate too. A kind outside the viewer's roles is left out of the list and is 403 to download;
 * a document of another investment is 404. Every download is written to the audit log.
 */

export const ADMIN_INVESTMENT_DOCUMENT_KINDS = ["payout_advice", "maturity_statement", "investment_certificate", "withdrawal_confirmation", "signing_certificate", "quarterly_statement", "annual_statement"] as const;
export type AdminInvestmentDocumentKind = (typeof ADMIN_INVESTMENT_DOCUMENT_KINDS)[number];

const STATEMENT_KIND: Record<AdminInvestmentDocumentKind, StatementKind> = {
  payout_advice: "payout_advice",
  maturity_statement: "maturity",
  investment_certificate: "investment_certificate",
  withdrawal_confirmation: "withdrawal_confirmation",
  signing_certificate: "signing_certificate",
  quarterly_statement: "quarterly",
  annual_statement: "annual",
};
const KIND_OF = new Map(Object.entries(STATEMENT_KIND).map(([kind, statementKind]) => [statementKind, kind as AdminInvestmentDocumentKind]));

const TITLE: Record<AdminInvestmentDocumentKind, string> = {
  payout_advice: "Payout advice",
  maturity_statement: "Maturity statement",
  investment_certificate: "Investment confirmation",
  withdrawal_confirmation: "Withdrawal confirmation",
  signing_certificate: "Signing certificate",
  quarterly_statement: "Quarterly statement",
  annual_statement: "Annual statement",
};

const SIGNING_CERTIFICATE_ROLES = [...new Set([...PAYMENTS_ADMIN_ROLES, ...COMPLIANCE_ROLES])];

/** Who may open each kind. */
export const INVESTMENT_DOCUMENT_ROLES: Record<AdminInvestmentDocumentKind, readonly string[]> = {
  payout_advice: PAYMENTS_ADMIN_ROLES,
  maturity_statement: PAYMENTS_ADMIN_ROLES,
  investment_certificate: PAYMENTS_ADMIN_ROLES,
  withdrawal_confirmation: PAYMENTS_ADMIN_ROLES,
  signing_certificate: SIGNING_CERTIFICATE_ROLES,
  quarterly_statement: PAYMENTS_ADMIN_ROLES,
  annual_statement: PAYMENTS_ADMIN_ROLES,
};

/** Everyone who may open at least one kind: the routes' own guard. */
export const INVESTMENT_DOCUMENT_READ_ROLES: string[] = [...new Set(Object.values(INVESTMENT_DOCUMENT_ROLES).flat())];

const mayOpen = (roles: readonly string[], kind: AdminInvestmentDocumentKind) => roles.some((r) => INVESTMENT_DOCUMENT_ROLES[kind].includes(r));

const FILE_NAME: Record<AdminInvestmentDocumentKind, (ref: string, day: string) => string> = {
  payout_advice: (ref, day) => `${BRAND.fileName}-payout-advice-${ref}-${day}.pdf`,
  maturity_statement: (ref) => `${BRAND.fileName}-maturity-statement-${ref}.pdf`,
  investment_certificate: (ref) => `${BRAND.fileName}-investment-confirmation-${ref}.pdf`,
  withdrawal_confirmation: (ref, day) => `${BRAND.fileName}-withdrawal-confirmation-${ref}-${day}.pdf`,
  signing_certificate: (ref) => `${BRAND.fileName}-signing-certificate-${ref}.pdf`,
  quarterly_statement: (ref, day) => `${BRAND.fileName}-quarterly-statement-${ref}-${day}.pdf`,
  annual_statement: (ref, day) => `${BRAND.fileName}-annual-statement-${ref}-${day}.pdf`,
};

/** A quarterly or annual statement is an administrator's to open here only once its batch is published (before, it is in the batch's own preview). */
const PUBLISHED_OR_NOT_BATCHED: Prisma.StatementWhereInput = { OR: [{ batchId: null }, { batch: { is: { status: "approved" } } }] };

export async function listInvestmentDocumentsAdmin(investmentId: string, roles: readonly string[]) {
  const investment = await prisma.investment.findUnique({ where: { id: investmentId }, select: { id: true, startDate: true } });
  if (!investment) throw new NotFoundError("Investment");
  const kinds = ADMIN_INVESTMENT_DOCUMENT_KINDS.filter((k) => mayOpen(roles, k));
  const rows = await prisma.statement.findMany({
    where: { investmentId, kind: { in: kinds.map((k) => STATEMENT_KIND[k]) }, ...PUBLISHED_OR_NOT_BATCHED },
    select: { id: true, kind: true, version: true, periodStart: true, periodEnd: true, generatedAt: true, contentHash: true, paymentTransaction: { select: { status: true } }, correctedBy: { select: { batch: { select: { status: true } } } } },
    orderBy: [{ generatedAt: "desc" }, { id: "desc" }],
  });
  return {
    documents: rows.map((r) => {
      const kind = KIND_OF.get(r.kind)!;
      // The investor's own list shows a withdrawal confirmation only while its payment is `completed` (statements/investorDocuments.ts).
      const returned = kind === "withdrawal_confirmation" && r.paymentTransaction?.status !== "completed";
      // A published correction replaces a quarterly or annual statement in the investor's documents (portfolio/documents.ts).
      const replaced = r.correctedBy.some((c) => c.batch?.status === "approved");
      return {
        id: r.id,
        kind,
        title: r.version > 1 ? `${TITLE[kind]} (corrected)` : TITLE[kind],
        generatedAt: r.generatedAt.toISOString(),
        periodStart: r.periodStart ? isoDay(r.periodStart) : null,
        periodEnd: r.periodEnd ? isoDay(r.periodEnd) : null,
        ...statementWindowNumbers(r, investment.startDate),
        contentHash: r.contentHash,
        visibleToInvestor: !returned && !replaced,
        returnedByBank: returned,
      };
    }),
  };
}

export async function getInvestmentDocumentDownloadAdmin(ctx: AuditContext & { roles: readonly string[] }, investmentId: string, documentId: string) {
  const doc = await prisma.statement.findFirst({
    where: { id: documentId, investmentId, kind: { in: ADMIN_INVESTMENT_DOCUMENT_KINDS.map((k) => STATEMENT_KIND[k]) }, ...PUBLISHED_OR_NOT_BATCHED },
    select: { id: true, kind: true, fileKey: true, contentHash: true, periodEnd: true, generatedAt: true, investment: { select: { internalRef: true } } },
  });
  if (!doc) throw new NotFoundError("Document");
  const kind = KIND_OF.get(doc.kind)!;
  if (!mayOpen(ctx.roles, kind)) throw new ForbiddenError("Your role cannot open this kind of document.");

  const filename = FILE_NAME[kind](doc.investment?.internalRef ?? "investment", isoDay(doc.periodEnd ?? doc.generatedAt));
  const url = await getPresignedGetUrl(doc.fileKey, DOCUMENT_DOWNLOAD_EXPIRY_SECONDS, { filename, contentType: "application/pdf" });
  await auditLog(prisma, { actor: ctx.actorId, action: "investor_document_opened", entity: "investment", entityId: investmentId, details: { statementId: doc.id, kind }, ip: ctx.ip ?? undefined });
  return { url, filename, expiresInSeconds: DOCUMENT_DOWNLOAD_EXPIRY_SECONDS, kind, contentHash: doc.contentHash };
}
