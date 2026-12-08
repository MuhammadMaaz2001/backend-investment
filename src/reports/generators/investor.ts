import { Prisma } from "../../generated/prisma/client";
import type { InvestmentStatus } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { addDays, isoDay } from "../../payouts/cadence";
import { balancesAsOf, money } from "../ledgerAsOf";
import { plainWords, yesNo } from "../labels";
import type { GeneratedReport, ReportPeriod } from "../types";

/**
 * Investor report: every investor registered by the end of a day, as they stood then. Investments by the status their events gave them that day, the
 * ledger balances summed from postings up to then, the agent their link named that day, payouts paid by then. What the platform does not keep a
 * history of (account status, KYC status, premium, the bank account's validation) is the value when the report was read, and its column says "now".
 * Names, RFIDs, countries and agent codes; never an email, a phone, an address, a date of birth, an identity or tax number, a bank detail, a risk
 * level or a screening result.
 */

const ZERO = new Prisma.Decimal(0);
/** An investment that still stands (the account-closure rule): signed or further, and not cancelled, reversed or finished. */
const NOT_LIVE: InvestmentStatus[] = ["draft", "cancelled", "funding_reversed", "withdrawn"];

export async function generateInvestor(period: ReportPeriod): Promise<GeneratedReport> {
  const asOf = period.end;
  const cutoff = addDays(asOf, 1);

  const [investors, investments, links, payouts, balances] = await Promise.all([
    prisma.investorProfile.findMany({
      where: { createdAt: { lt: cutoff } },
      select: {
        id: true,
        fullName: true,
        investorRfid: true,
        country: true,
        nationality: true,
        isPremium: true,
        referredByAgentId: true,
        createdAt: true,
        user: { select: { status: true } },
        kycProfile: { select: { kycType: true, status: true, approvedAt: true, companyKyc: { select: { companyName: true } } } },
        investingAccounts: { select: { validationStatus: true, createdAt: true }, orderBy: { createdAt: "desc" } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.investment.findMany({
      where: { createdAt: { lt: cutoff } },
      select: { investorId: true, principal: true, status: true, events: { where: { createdAt: { lt: cutoff } }, select: { type: true, toStatus: true, createdAt: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
    }),
    prisma.agentReferralLink.findMany({
      where: { status: { in: ["approved", "superseded"] }, effectiveFrom: { lte: asOf } },
      select: { investorId: true, agent: { select: { agentCode: true } } },
      orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }],
    }),
    prisma.payout.findMany({ where: { status: "paid", paidDate: { lte: asOf } }, select: { netAmount: true, investment: { select: { investorId: true } } } }),
    balancesAsOf(asOf),
  ]);

  const agentCodes = new Map((await prisma.agentProfile.findMany({ select: { id: true, agentCode: true } })).map((a) => [a.id, a.agentCode]));
  const agentOnDay = new Map<string, string>();
  for (const l of links) agentOnDay.set(l.investorId, l.agent?.agentCode ?? ""); // the latest in force wins

  type Tally = { live: number; committed: Prisma.Decimal; firstActivated: Date | null };
  const tally = new Map<string, Tally>();
  for (const inv of investments) {
    const t = tally.get(inv.investorId) ?? { live: 0, committed: ZERO, firstActivated: null };
    // An investment with no events at all predates them: its status now stands in.
    const statusOnDay = inv.events.length ? inv.events.at(-1)!.toStatus : inv.status;
    if (statusOnDay && !NOT_LIVE.includes(statusOnDay)) {
      t.live += 1;
      t.committed = t.committed.plus(inv.principal);
    }
    const activated = inv.events.find((e) => e.type === "activated")?.createdAt ?? null;
    if (activated && (!t.firstActivated || activated < t.firstActivated)) t.firstActivated = activated;
    tally.set(inv.investorId, t);
  }
  const paidTo = new Map<string, Prisma.Decimal>();
  for (const p of payouts) paidTo.set(p.investment.investorId, (paidTo.get(p.investment.investorId) ?? ZERO).plus(p.netAmount));
  const balanceOf = (id: string, type: string) => balances.filter((b) => b.ownerType === "investor" && b.ownerId === id && b.accountType === type).reduce((s, b) => s.plus(b.balance), ZERO);

  const rows = investors.map((p) => {
    const t = tally.get(p.id) ?? { live: 0, committed: ZERO, firstActivated: null };
    const account = p.investingAccounts[0];
    return {
      name: p.fullName,
      rfid: p.investorRfid ?? "",
      type: plainWords(p.kycProfile?.kycType ?? null) || "Not yet chosen",
      company: p.kycProfile?.companyKyc?.companyName ?? "",
      country: p.country,
      nationality: p.nationality,
      registered: p.createdAt,
      accountStatus: plainWords(p.user.status),
      kycStatus: p.kycProfile ? plainWords(p.kycProfile.status) : "Not started",
      kycApproved: p.kycProfile?.approvedAt ?? null,
      premium: yesNo(p.isPremium),
      agent: agentOnDay.has(p.id) ? agentOnDay.get(p.id)! : p.referredByAgentId && !links.some((l) => l.investorId === p.id) ? (agentCodes.get(p.referredByAgentId) ?? "") : "",
      firstActivated: t.firstActivated,
      live: t.live,
      committed: money(t.committed),
      locked: money(balanceOf(p.id, "locked_principal")),
      accrued: money(balanceOf(p.id, "profit_accrued")),
      payable: money(balanceOf(p.id, "profit_payable")),
      withdrawable: money(balanceOf(p.id, "withdrawable")),
      pendingWithdrawal: money(balanceOf(p.id, "pending_withdrawal")),
      paid: money(paidTo.get(p.id) ?? ZERO),
      bankOnFile: yesNo(Boolean(account)),
      bankValidation: account ? plainWords(account.validationStatus) : "",
    };
  });

  const count = (pick: (r: (typeof rows)[number]) => boolean) => rows.filter(pick).length;
  const kycCounts = new Map<string, number>();
  for (const r of rows) kycCounts.set(r.kycStatus, (kycCounts.get(r.kycStatus) ?? 0) + 1);

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 60 },
          { header: "Count", key: "count", kind: "int" },
          { header: "Amount (USD)", key: "amount", kind: "money" },
        ],
        rows: [
          { measure: `As of the end of ${isoDay(asOf)} (UTC)`, count: null, amount: null },
          { measure: "Investors registered", count: rows.length, amount: null },
          { measure: "Individuals", count: count((r) => r.type === "Individual"), amount: null },
          { measure: "Companies", count: count((r) => r.type === "Business"), amount: null },
          { measure: "Premium investors now", count: count((r) => r.premium === "Yes"), amount: null },
          { measure: "Investors with an investment standing on the day", count: count((r) => r.live > 0), amount: null },
          { measure: "Capital committed on the day", count: null, amount: money(rows.reduce((t, r) => t.plus(r.committed), ZERO)) },
          { measure: "Capital locked on the day, per the ledger", count: count((r) => r.locked !== 0), amount: money(rows.reduce((t, r) => t.plus(r.locked), ZERO)) },
          ...[...kycCounts].sort(([a], [b]) => a.localeCompare(b)).map(([status, n]) => ({ measure: `KYC status now: ${status}`, count: n, amount: null })),
        ],
      },
      {
        name: "Investors",
        detail: true,
        columns: [
          { header: "Investor", key: "name", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Type", key: "type", kind: "text", width: 14 },
          { header: "Company name", key: "company", kind: "text", width: 30 },
          { header: "Country", key: "country", kind: "text", width: 10 },
          { header: "Nationality", key: "nationality", kind: "text", width: 12 },
          { header: "Registered on", key: "registered", kind: "date" },
          { header: "Account status now", key: "accountStatus", kind: "text", width: 16 },
          { header: "KYC status now", key: "kycStatus", kind: "text", width: 20 },
          { header: "KYC approved on", key: "kycApproved", kind: "date" },
          { header: "Premium now", key: "premium", kind: "text", width: 12 },
          { header: "Agent on the day", key: "agent", kind: "text", width: 14 },
          { header: "First activated on", key: "firstActivated", kind: "date" },
          { header: "Investments standing on the day", key: "live", kind: "int" },
          { header: "Capital committed", key: "committed", kind: "money" },
          { header: "Capital locked", key: "locked", kind: "money" },
          { header: "Profit accrued", key: "accrued", kind: "money" },
          { header: "Profit payable", key: "payable", kind: "money" },
          { header: "Withdrawable", key: "withdrawable", kind: "money" },
          { header: "Pending withdrawal", key: "pendingWithdrawal", kind: "money" },
          { header: "Payouts paid to date (net)", key: "paid", kind: "money" },
          { header: "Bank account on file now", key: "bankOnFile", kind: "text", width: 14 },
          { header: "Bank check now", key: "bankValidation", kind: "text", width: 16 },
        ],
        rows,
      },
    ],
  };
}
