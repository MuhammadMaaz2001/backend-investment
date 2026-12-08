import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { bankDetailsForRead } from "../investors/service";

/**
 * Every investment links to the investing account its payouts and refunds go to
 * (`investments.investing_account_id`). It is a LIVE link: a payout follows the investor's current
 * bank details, while the agreement keeps its own frozen copy (`agreement_party_snapshot`).
 *
 * The account is the investor's newest — the same rule the agreement snapshot uses
 * (`buildAgreementPartySnapshot`), so the link and the document always name the same account.
 */
export async function newestInvestingAccountId(db: Prisma.TransactionClient | typeof prisma, investorId: string): Promise<string | null> {
  const account = await db.investingAccount.findFirst({ where: { investorId }, orderBy: { createdAt: "desc" }, select: { id: true } });
  return account?.id ?? null;
}

export interface UnresolvedInvestment {
  investmentId: string;
  internalRef: string;
  investorId: string;
  reason: "no_account" | "several_accounts";
}

export interface LinkReviewCase {
  investmentId: string;
  internalRef: string;
  status: string;
  /** Plain words; never a bank value. */
  notes: string[];
}

export interface InvestingAccountBackfillReport {
  linked: number;
  alreadyLinked: number;
  /** Left null, never guessed. */
  unresolved: UnresolvedInvestment[];
  /** Linked, but what the linked account holds now differs from what the signed agreement printed (or is empty). Nothing is corrected. */
  review: LinkReviewCase[];
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const normaliseName = (v: unknown) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").toLowerCase() : "");

/**
 * Links every investment that has no investing account yet to its investor's account — only where the
 * investor has exactly one, since nothing here may guess between several. Idempotent: an investment
 * already linked is never touched. Reports what it could not resolve, and the linked investments whose
 * account no longer matches their signed agreement; it corrects nothing.
 */
export async function backfillInvestingAccountLinks(): Promise<InvestingAccountBackfillReport> {
  const accounts = await prisma.investingAccount.findMany({ select: { id: true, investorId: true, legalName: true, bankDetails: true } });
  const byInvestor = new Map<string, typeof accounts>();
  for (const account of accounts) byInvestor.set(account.investorId, [...(byInvestor.get(account.investorId) ?? []), account]);

  const rows = await prisma.investment.findMany({
    select: { id: true, internalRef: true, status: true, investorId: true, investingAccountId: true, agreementPartySnapshot: true },
    orderBy: { createdAt: "asc" },
  });

  const report: InvestingAccountBackfillReport = { linked: 0, alreadyLinked: 0, unresolved: [], review: [] };
  for (const row of rows) {
    if (row.investingAccountId) {
      report.alreadyLinked += 1;
      continue;
    }
    const candidates = byInvestor.get(row.investorId) ?? [];
    if (candidates.length !== 1) {
      report.unresolved.push({
        investmentId: row.id,
        internalRef: row.internalRef,
        investorId: row.investorId,
        reason: candidates.length === 0 ? "no_account" : "several_accounts",
      });
      continue;
    }
    const account = candidates[0];
    const moved = await prisma.investment.updateMany({ where: { id: row.id, investingAccountId: null }, data: { investingAccountId: account.id } });
    if (moved.count === 0) continue;
    report.linked += 1;

    const notes: string[] = [];
    const current = bankDetailsForRead(account.bankDetails);
    if (Object.keys(current).length === 0) notes.push("The account has no bank details at all.");
    const snapshot = row.agreementPartySnapshot as { bankDetails?: { legalName?: string; details?: unknown } | null } | null;
    if (snapshot?.bankDetails) {
      if (normaliseName(snapshot.bankDetails.legalName) !== normaliseName(account.legalName)) notes.push("The account holder's name differs from the signed agreement.");
      if (stable(bankDetailsForRead(snapshot.bankDetails.details as Prisma.JsonValue)) !== stable(current) && Object.keys(current).length > 0) {
        notes.push("The bank details differ from the signed agreement.");
      }
    }
    if (notes.length > 0) report.review.push({ investmentId: row.id, internalRef: row.internalRef, status: row.status, notes });
  }
  return report;
}
