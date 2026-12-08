import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { BankValidationStatus, InvestmentStatus, KycProfileStatus, PayoutFrequency } from "../generated/prisma/client";
import { NotFoundError } from "../errors/AppError";
import { PLATFORM_CURRENCY } from "../config/constants";
import { investorCountry } from "../lib/country";
import { containsPattern } from "../lib/likePattern";
import { maturityKindOf } from "../maturity/kind";
import { getInvestorBankSummary } from "./bank/service";
import type { DirectoryKycStatus, ListInvestorsAdminQueryInput } from "./adminSchema";

/**
 * The investor directory (`GET /admin/investors`) and one investor's summary (`GET /admin/investors/:id`).
 * Read-only; money figures only, no returns, profit or payouts (those wait for the profit-period work).
 *
 * Definitions, kept in one place so the list, the summary and the documentation say the same thing:
 *   - A *commitment* is an investment that has been signed and still stands: docs_signed, pending_funding,
 *     funding_received, funding_shortfall, pending_approval, active or matured. A draft was never signed;
 *     cancelled, withdrawn and funding_reversed investments no longer stand.
 *   - `investmentCount`, `committedTotal` (sum of principal), `packages` and `payoutFrequencies` all describe
 *     the commitments. `activeInvestmentCount` counts the active ones.
 *   - `activeCapital` is the investor's `locked_principal` ledger balance (capital deployed and locked for
 *     them), read from the ledger, never summed from investment rows.
 *   - `bankStatus` is the stored validation state of the investor's newest payout account: `none` when they
 *     have no account, else validated | not_validated | refused. (Whether every required field is present is
 *     the live check on the summary's `bank.readiness`; the list only needs the stored state, which it can
 *     filter in one query.)
 *   - `kycStatus` is the KYC case's status with `submitted` shown as `pending` (the compliance queue's own
 *     word), or `not_started` when the investor has no case.
 */

export const COMMITMENT_STATUSES: InvestmentStatus[] = ["docs_signed", "pending_funding", "funding_received", "funding_shortfall", "pending_approval", "active", "matured"];

export type BankStatus = "none" | BankValidationStatus;

const zero = new Prisma.Decimal(0);

export function directoryKycStatus(status: KycProfileStatus | null | undefined): DirectoryKycStatus {
  if (!status) return "not_started";
  return status === "submitted" ? "pending" : status;
}

interface PageIds {
  ids: string[];
  total: number;
}

/** The ids on one page, in order, and how many investors match in all. Filtering, sorting and paging all
 * happen in the database; everything else about the rows is fetched in batches afterwards. */
async function findDirectoryPage(query: ListInvestorsAdminQueryInput): Promise<PageIds> {
  const conditions: Prisma.Sql[] = [];

  if (query.search) {
    const pattern = containsPattern(query.search);
    conditions.push(Prisma.sql`(ip.full_name ILIKE ${pattern} OR u.email ILIKE ${pattern} OR ip.investor_rfid ILIKE ${pattern})`);
  }
  if (query.kycStatus) {
    conditions.push(
      query.kycStatus === "not_started"
        ? Prisma.sql`kp.id IS NULL`
        : Prisma.sql`kp.status = ${query.kycStatus === "pending" ? "submitted" : query.kycStatus}::"KycProfileStatus"`,
    );
  }
  if (query.premium) conditions.push(Prisma.sql`ip.is_premium = ${query.premium === "true"}`);
  if (query.bankStatus) {
    conditions.push(query.bankStatus === "none" ? Prisma.sql`ia.validation_status IS NULL` : Prisma.sql`ia.validation_status = ${query.bankStatus}::"BankValidationStatus"`);
  }
  const where = conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}` : Prisma.empty;

  const from = Prisma.sql`
    FROM investor_profiles ip
    JOIN users u ON u.id = ip.user_id
    LEFT JOIN kyc_profiles kp ON kp.investor_id = ip.id
    LEFT JOIN ledger_accounts la
      ON la.owner_type = 'investor' AND la.owner_id = ip.id AND la.account_type = 'locked_principal' AND la.currency = ${PLATFORM_CURRENCY}
    LEFT JOIN LATERAL (
      SELECT validation_status FROM investing_accounts WHERE investor_id = ip.id ORDER BY created_at DESC LIMIT 1
    ) ia ON TRUE
    ${where}
  `;

  const sortExpression = query.sort === "capital" ? Prisma.sql`COALESCE(la.balance, 0)` : Prisma.sql`ip.created_at`;
  const direction = query.order === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;

  const [rows, counted] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT ip.id AS "id" ${from}
      ORDER BY ${sortExpression} ${direction}, ip.id ASC
      LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}
    `),
    prisma.$queryRaw<{ count: bigint }[]>(Prisma.sql`SELECT COUNT(*) AS "count" ${from}`),
  ]);
  return { ids: rows.map((r) => r.id), total: Number(counted[0]?.count ?? 0) };
}

interface CommitmentRow {
  investorId: string;
  status: InvestmentStatus;
  principal: Prisma.Decimal;
  payoutFrequency: PayoutFrequency | null;
  package: { id: string; name: string };
}

async function loadCommitments(investorIds: string[]): Promise<Map<string, CommitmentRow[]>> {
  const rows = await prisma.investment.findMany({
    where: { investorId: { in: investorIds }, status: { in: COMMITMENT_STATUSES } },
    select: { investorId: true, status: true, principal: true, payoutFrequency: true, package: { select: { id: true, name: true } } },
    orderBy: { createdAt: "asc" },
  });
  const byInvestor = new Map<string, CommitmentRow[]>();
  for (const row of rows) byInvestor.set(row.investorId, [...(byInvestor.get(row.investorId) ?? []), row]);
  return byInvestor;
}

/** Each investor's `locked_principal` ledger balance. */
async function loadActiveCapital(investorIds: string[]): Promise<Map<string, Prisma.Decimal>> {
  const accounts = await prisma.ledgerAccount.findMany({
    where: { ownerType: "investor", ownerId: { in: investorIds }, accountType: "locked_principal", currency: PLATFORM_CURRENCY },
    select: { ownerId: true, balance: true },
  });
  return new Map(accounts.map((a) => [a.ownerId, a.balance]));
}

/** The stored validation state of each investor's newest payout account. */
async function loadBankStatuses(investorIds: string[]): Promise<Map<string, BankStatus>> {
  const accounts = await prisma.investingAccount.findMany({
    where: { investorId: { in: investorIds } },
    select: { investorId: true, validationStatus: true },
    orderBy: { createdAt: "desc" },
  });
  const map = new Map<string, BankStatus>();
  for (const a of accounts) if (!map.has(a.investorId)) map.set(a.investorId, a.validationStatus);
  return map;
}

function totalsFor(commitments: CommitmentRow[], capital: Prisma.Decimal | undefined) {
  const packages = new Map<string, string>();
  const frequencies = new Set<PayoutFrequency>();
  let committed = zero;
  for (const c of commitments) {
    committed = committed.plus(c.principal);
    packages.set(c.package.id, c.package.name);
    if (c.payoutFrequency) frequencies.add(c.payoutFrequency);
  }
  return {
    investmentCount: commitments.length,
    activeInvestmentCount: commitments.filter((c) => c.status === "active").length,
    committedTotal: committed.toFixed(2),
    activeCapital: (capital ?? zero).toFixed(2),
    packages: [...packages].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    payoutFrequencies: [...frequencies].sort(),
  };
}

export async function listInvestorsAdmin(query: ListInvestorsAdminQueryInput) {
  const { ids, total } = await findDirectoryPage(query);
  if (ids.length === 0) return { investors: [], total, page: query.page, pageSize: query.pageSize };

  const [profiles, commitments, capital, banks] = await Promise.all([
    prisma.investorProfile.findMany({
      where: { id: { in: ids } },
      select: { id: true, fullName: true, investorRfid: true, isPremium: true, createdAt: true, user: { select: { email: true } }, kycProfile: { select: { status: true } } },
    }),
    loadCommitments(ids),
    loadActiveCapital(ids),
    loadBankStatuses(ids),
  ]);
  const profileById = new Map(profiles.map((p) => [p.id, p]));

  return {
    investors: ids.flatMap((id) => {
      const p = profileById.get(id);
      if (!p) return [];
      return [
        {
          id: p.id,
          fullName: p.fullName,
          email: p.user.email,
          rfid: p.investorRfid,
          kycStatus: directoryKycStatus(p.kycProfile?.status),
          isPremium: p.isPremium,
          ...totalsFor(commitments.get(id) ?? [], capital.get(id)),
          bankStatus: banks.get(id) ?? ("none" as BankStatus),
          joinedAt: p.createdAt.toISOString(),
        },
      ];
    }),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** One investor: who they are, where their KYC and payout account stand, and every investment they have
 * signed or are part-way through (drafts are not shown). Admin-wide lookup, so an unknown id is a plain 404. */
export async function getInvestorSummaryAdmin(investorId: string) {
  const profile = await prisma.investorProfile.findUnique({
    where: { id: investorId },
    include: { user: { select: { email: true, status: true, emailVerified: true } }, kycProfile: { select: { id: true, status: true, kycType: true, submittedAt: true, approvedAt: true, countryOfResidence: true } } },
  });
  if (!profile) throw new NotFoundError("Investor");

  const [investments, commitments, capital, bank] = await Promise.all([
    prisma.investment.findMany({
      where: { investorId, status: { not: "draft" } },
      select: {
        id: true,
        internalRef: true,
        status: true,
        originalMaturityDate: true,
        principal: true,
        amountReceived: true,
        currency: true,
        payoutFrequency: true,
        createdAt: true,
        package: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    loadCommitments([investorId]),
    loadActiveCapital([investorId]),
    getInvestorBankSummary(investorId),
  ]);

  const totals = totalsFor(commitments.get(investorId) ?? [], capital.get(investorId));
  const kyc = profile.kycProfile;

  return {
    investor: {
      id: profile.id,
      fullName: profile.fullName,
      email: profile.user.email,
      phone: profile.phone,
      country: investorCountry(kyc?.countryOfResidence, profile.country) ?? "",
      nationality: profile.nationality,
      rfid: profile.investorRfid,
      isPremium: profile.isPremium,
      accountStatus: profile.user.status,
      emailVerified: profile.user.emailVerified,
      referredByAgentId: profile.referredByAgentId,
      joinedAt: profile.createdAt.toISOString(),
    },
    kyc: {
      status: directoryKycStatus(kyc?.status),
      kycId: kyc?.id ?? null,
      kycType: kyc?.kycType ?? null,
      submittedAt: kyc?.submittedAt ? kyc.submittedAt.toISOString() : null,
      approvedAt: kyc?.approvedAt ? kyc.approvedAt.toISOString() : null,
      link: kyc ? { method: "GET" as const, path: `/admin/compliance/${kyc.id}` } : null,
    },
    bank: {
      status: (bank.account?.validationStatus ?? "none") as BankStatus,
      bankAccount: bank.bankAccount,
      readiness: bank.readiness,
      pendingChange: bank.pendingChange,
      history: { method: "GET" as const, path: `/admin/investors/${profile.id}/bank-account` },
    },
    totals,
    investments: investments.map((i) => ({
      id: i.id,
      internalRef: i.internalRef,
      status: i.status,
      maturityKind: maturityKindOf(i),
      package: i.package,
      principal: i.principal.toFixed(2),
      amountReceived: i.amountReceived ? i.amountReceived.toFixed(2) : null,
      currency: i.currency,
      payoutFrequency: i.payoutFrequency,
      createdAt: i.createdAt.toISOString(),
      links: {
        detail: { method: "GET" as const, path: `/admin/investments/${i.id}` },
        ledger: { method: "GET" as const, path: "/admin/ledger/transactions", query: { sourceType: "investment", sourceId: i.id } },
      },
    })),
  };
}
