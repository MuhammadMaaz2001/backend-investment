import { prisma } from "../lib/prisma";
import {
  findInvestmentCertificatesMissing,
  findSigningCertificatesMissing,
  findWithdrawalConfirmationsMissing,
  generateInvestmentCertificate,
  generateSigningCertificate,
  generateWithdrawalConfirmation,
  type InvestorDocumentOutcome,
} from "./investorDocuments";

/**
 * Writes the three investor documents for records that existed before them (a one-off for the dev database, run by
 * scripts/dev-backfill-investor-documents.ts): an investment confirmation for every activated investment, a withdrawal confirmation for
 * every payment that paid a withdrawal, a signing certificate for every signed envelope. No bell entry: these are not news. Idempotent: a
 * document that exists is left alone. An activated investment with no signed return range is reported, never guessed.
 */

export interface BackfillCount {
  created: number;
  existed: number;
  notReady: number;
}

export interface DocumentBackfillReport {
  investmentCertificates: BackfillCount;
  withdrawalConfirmations: BackfillCount;
  signingCertificates: BackfillCount;
  /** Activated investments that cannot have a confirmation yet, by reference, with why. */
  unresolved: { internalRef: string; reason: string }[];
}

const BATCH = 200;

async function drain(find: (limit: number) => Promise<{ id: string }[]>, generate: (id: string) => Promise<InvestorDocumentOutcome>): Promise<BackfillCount> {
  const count: BackfillCount = { created: 0, existed: 0, notReady: 0 };
  const tried = new Set<string>();
  for (;;) {
    const batch = (await find(BATCH)).filter((r) => !tried.has(r.id));
    if (batch.length === 0) return count;
    for (const { id } of batch) {
      tried.add(id);
      const outcome = await generate(id);
      if (outcome === "created") count.created += 1;
      else if (outcome === "exists") count.existed += 1;
      else count.notReady += 1;
    }
  }
}

export async function backfillInvestorDocuments(): Promise<DocumentBackfillReport> {
  const investmentCertificates = await drain(findInvestmentCertificatesMissing, (id) => generateInvestmentCertificate(id, { notify: false }));
  const withdrawalConfirmations = await drain(findWithdrawalConfirmationsMissing, (id) => generateWithdrawalConfirmation(id, { notify: false }));
  const signingCertificates = await drain(findSigningCertificatesMissing, (id) => generateSigningCertificate(id));
  const noRange = await prisma.investment.findMany({
    where: { startDate: { not: null }, statements: { none: { kind: "investment_certificate" } }, OR: [{ roiMinAnnual: null }, { roiMaxAnnual: null }] },
    select: { internalRef: true },
    orderBy: { createdAt: "asc" },
  });
  return {
    investmentCertificates,
    withdrawalConfirmations,
    signingCertificates,
    unresolved: noRange.map((i) => ({ internalRef: i.internalRef, reason: "no signed return range yet (a super admin supplies it); its confirmation is written once it is" })),
  };
}
