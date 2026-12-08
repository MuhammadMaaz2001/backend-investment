import { Prisma } from "../generated/prisma/client";
import type { InvestmentStatus } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { PLATFORM_CURRENCY } from "../config/constants";
import { resolveOwnInvestorProfile } from "../investors/service";
import { COMMITMENT_STATUSES } from "../investors/adminService";
import { OPEN_LINE_STATUSES } from "../payouts/planning";
import { getPayoutSettings } from "../payouts/settings";
import { isoDay, startOfUtcDay } from "../payouts/cadence";
import { maturityKindOf } from "../maturity/kind";
import { MATURITY_OUTCOME_INCLUDE, maturityOutcomeOf } from "../maturity/outcome";
import { investorHoldMessage } from "../lib/investorHoldReason";
import { awaitedPeriodEnd, loadPeriodDates } from "./awaitedPeriod";
import { addRanges, nextPayoutOf, remainingRange, zeroRange, type DollarRange, type NextPayout, type OpenLine, type OutlookInput } from "./outlook";

/**
 * The investor's read model of what their investments pay (Slice 4, 6.4). Ownership comes from the session only.
 * Every figure here is either a payout that was really paid, a payout line that really exists, or a range worked out
 * from the range frozen at signing (portfolio/outlook.ts). Nothing is read from a profit period or a distribution, and
 * nothing the returns engine works out (a period's rate or result, the split, the company's share, the floor or cap as such,
 * the buffer, an advance, a loss, anything accrued but not yet paid) is selected, computed or returned.
 */

const ZERO = new Prisma.Decimal(0);
const money = (d: Prisma.Decimal) => d.toFixed(2);
const rangeView = (r: DollarRange) => ({ min: money(r.min), max: money(r.max) });
const todayUtc = () => startOfUtcDay(new Date());

/** The statuses from which an investment pays out. */
const PAYING_STATUSES: readonly InvestmentStatus[] = ["active", "matured"];
/** An investment in one of these was activated: running, matured (an early exit included), or closed out by a withdrawal or reinvestment. */
const ACTIVATED_STATUSES: readonly InvestmentStatus[] = ["active", "matured", "withdrawn"];
/** Signed and funding, but not yet running. */
const IN_PROGRESS_STATUSES: readonly InvestmentStatus[] = ["docs_signed", "pending_funding", "funding_received", "funding_shortfall", "pending_approval"];

function nextPayoutView(n: NextPayout | null) {
  if (!n) return null;
  return { state: n.state, expectedDate: isoDay(n.expectedDate), periodEnd: isoDay(n.periodEnd), range: rangeView(n.range), amount: n.amount ? money(n.amount) : null, holdMessage: n.holdMessage };
}

/** The investor's own balances that make up what their capital is worth now (credit-normal, so each balance is the amount). */
const VALUE_ACCOUNTS = ["locked_principal", "withdrawable", "pending_withdrawal"] as const;

/** A paying investment's outlook input (portfolio/outlook.ts), for the dashboard's payouts by month. */
export interface InvestmentOutlook {
  investmentId: string;
  internalRef: string;
  input: OutlookInput;
}

export async function getPortfolio(userId: string, today: Date = todayUtc()) {
  return (await readPortfolio(userId, today)).portfolio;
}

/** The portfolio, and the outlook input of each paying investment it was worked out from. */
export async function readPortfolio(userId: string, today: Date = todayUtc()) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investments = await prisma.investment.findMany({
    where: { investorId: investor.id, status: { not: "draft" } },
    include: {
      package: { select: { name: true } },
      payouts: { select: { id: true, status: true, cadenceEnd: true, coveredFrom: true, coveredThrough: true, netAmount: true, paidDate: true, heldInvestorReason: true } },
      // The investment a matured one was reinvested into (a cancelled draft no longer counts), and what its outcome is worked out from.
      reinvestments: { where: { status: { not: "cancelled" } }, select: { id: true, investorId: true }, take: 1 },
      ...MATURITY_OUTCOME_INCLUDE,
    },
    orderBy: { createdAt: "desc" },
  });
  const settings = await getPayoutSettings();
  // The end dates of the profit periods (nothing else about them), so a payout that waits on one is not promised before it has ended.
  const periodDates = await loadPeriodDates(prisma, [...new Set(investments.map((i) => i.packageId))]);
  // Principal moves between these three and never sits in two at once: a settlement moves it from locked to withdrawable (less what the
  // investor already sees taken off their amount due), a withdrawal's approval on to pending_withdrawal, a reinvestment back to locked; a
  // paid withdrawal takes it out. Profit never passes through any of them.
  const accounts = await prisma.ledgerAccount.findMany({
    where: { ownerType: "investor", ownerId: investor.id, accountType: { in: [...VALUE_ACCOUNTS] }, currency: PLATFORM_CURRENCY },
    select: { accountType: true, balance: true },
  });
  const balanceOf = (type: (typeof VALUE_ACCOUNTS)[number]) => accounts.find((a) => a.accountType === type)?.balance ?? ZERO;
  const locked = balanceOf("locked_principal");
  const withdrawable = balanceOf("withdrawable");
  const withdrawalOnItsWay = balanceOf("pending_withdrawal");
  const reinvested = await reinvestedPrincipal(investments.filter((i) => i.reinvestedFromInvestmentId && ACTIVATED_STATUSES.includes(i.status)).map((i) => i.id));

  let committed = ZERO;
  let totalInvested = ZERO;
  let paidToDate = ZERO;
  let remainingTotal = zeroRange();
  const counts = { active: 0, matured: 0, inProgress: 0, closed: 0 };
  const upcoming: { investmentId: string; internalRef: string; next: NextPayout }[] = [];
  const outlooks: InvestmentOutlook[] = [];

  const rows = investments.map((inv) => {
    if (COMMITMENT_STATUSES.includes(inv.status)) committed = committed.plus(inv.principal);
    if (ACTIVATED_STATUSES.includes(inv.status)) {
      // A reinvestment's principal was already counted in the investment it came from: only what goes beyond it is new money.
      const fromEarlier = inv.reinvestedFromInvestmentId ? (reinvested.get(inv.id) ?? inv.principal) : ZERO;
      const newMoney = inv.principal.minus(fromEarlier);
      if (newMoney.gt(ZERO)) totalInvested = totalInvested.plus(newMoney);
    }
    if (inv.status === "active") counts.active += 1;
    else if (inv.status === "matured") counts.matured += 1;
    else if (IN_PROGRESS_STATUSES.includes(inv.status)) counts.inProgress += 1;
    else counts.closed += 1; // paid out or reinvested in full (withdrawn), cancelled, or funding reversed: every investment past draft is counted in exactly one

    const base = {
      id: inv.id,
      internalRef: inv.internalRef,
      packageName: inv.package.name,
      status: inv.status,
      maturityKind: maturityKindOf(inv),
      maturityOutcome: maturityOutcomeOf(inv),
      // Marked as a pool investment (the investor accepted pooling); only whether it has been placed, never the pool or its other members.
      poolInvestment: inv.poolingAcceptedAt ? { state: inv.poolId ? ("in_pool" as const) : ("waiting_for_pool" as const) } : null,
      // The investment started from a matured one by a reinvestment; the investor's own (a reinvestment is only ever created for the owner of its source, checked again here).
      reinvestedIntoInvestmentId: inv.reinvestments.find((r) => r.investorId === inv.investorId)?.id ?? null,
      principal: money(inv.principal),
      currency: inv.currency,
      startDate: inv.startDate ? isoDay(inv.startDate) : null,
      maturityDate: inv.maturityDate ? isoDay(inv.maturityDate) : null,
      payoutFrequency: inv.payoutFrequency,
      annualReturnRange: inv.roiMinAnnual && inv.roiMaxAnnual ? { minPct: inv.roiMinAnnual.toFixed(2), maxPct: inv.roiMaxAnnual.toFixed(2) } : null,
    };
    // What was paid is reported for every investment, closed ones included: the total, the dashboard's figures and the payout chart all count the same payouts.
    const paidLines = inv.payouts.filter((p) => p.status === "paid");
    const paidTotal = paidLines.reduce((t, p) => t.plus(p.netAmount), ZERO);
    paidToDate = paidToDate.plus(paidTotal);
    const paidThrough = paidLines.reduce<Date | null>((latest, p) => (!latest || p.coveredThrough > latest ? p.coveredThrough : latest), null);
    const lastPaidDate = paidLines.reduce<Date | null>((latest, p) => (p.paidDate && (!latest || p.paidDate > latest) ? p.paidDate : latest), null);
    const paid = { total: money(paidTotal), count: paidLines.length, lastPaidDate: lastPaidDate ? isoDay(lastPaidDate) : null };

    const paying = PAYING_STATUSES.includes(inv.status) && inv.startDate && inv.maturityDate && inv.payoutFrequency;
    // A closed investment (paid out in full) has nothing to come, but it did pay.
    if (!paying) return { ...base, paid: inv.status === "withdrawn" ? paid : null, nextPayout: null, remaining: null };

    const open = inv.payouts.find((p) => (OPEN_LINE_STATUSES as readonly string[]).includes(p.status));
    const openLine: OpenLine | null = open ? { status: open.status, cadenceEnd: open.cadenceEnd, coveredFrom: open.coveredFrom, coveredThrough: open.coveredThrough, netAmount: open.netAmount, holdMessage: investorHoldMessage(open) } : null;

    let next: NextPayout | null = null;
    let remaining = zeroRange();
    if (inv.roiMinAnnual && inv.roiMaxAnnual) {
      const input: OutlookInput = {
        frequency: inv.payoutFrequency!,
        startDate: inv.startDate!,
        maturityDate: inv.maturityDate!,
        principal: inv.principal,
        roiMinAnnual: inv.roiMinAnnual,
        roiMaxAnnual: inv.roiMaxAnnual,
        today,
        paidThrough,
        openLine,
        minimumPayout: settings.minimumPayout,
        awaitedPeriodEnd: (from: Date, through: Date) => awaitedPeriodEnd(periodDates.get(inv.packageId) ?? [], from, through),
      };
      next = nextPayoutOf(input);
      remaining = remainingRange(input);
      outlooks.push({ investmentId: inv.id, internalRef: inv.internalRef, input });
    }
    remainingTotal = addRanges(remainingTotal, remaining);
    if (next) upcoming.push({ investmentId: inv.id, internalRef: inv.internalRef, next });

    return {
      ...base,
      paid,
      nextPayout: nextPayoutView(next),
      remaining: { range: rangeView(remaining) },
    };
  });

  const soonest = [...upcoming].sort((a, b) => a.next.expectedDate.getTime() - b.next.expectedDate.getTime() || a.internalRef.localeCompare(b.internalRef))[0];

  const portfolio = {
    asOf: isoDay(today),
    totals: {
      committed: money(committed),
      totalInvested: money(totalInvested),
      activeCapital: money(locked),
      withdrawable: money(withdrawable),
      withdrawalOnItsWay: money(withdrawalOnItsWay),
      currentValue: money(locked.plus(withdrawable).plus(withdrawalOnItsWay)),
      paidToDate: money(paidToDate),
      remaining: { range: rangeView(remainingTotal) },
      nextPayout: soonest ? { investmentId: soonest.investmentId, internalRef: soonest.internalRef, ...nextPayoutView(soonest.next)! } : null,
      counts,
    },
    investments: rows,
  };
  return { portfolio, outlooks };
}

/** How much of each reinvestment's principal was a matured investment's principal locked in again: the locked_principal credit of its `reinvestment` booking. */
async function reinvestedPrincipal(investmentIds: string[]): Promise<Map<string, Prisma.Decimal>> {
  const out = new Map<string, Prisma.Decimal>();
  if (investmentIds.length === 0) return out;
  const entries = await prisma.ledgerTransaction.findMany({
    where: { sourceType: "investment", idempotencyKey: { in: investmentIds.map((id) => `reinvestment:${id}`) } },
    select: { sourceId: true, postings: { where: { direction: "credit", account: { ownerType: "investor", accountType: "locked_principal" } }, select: { amount: true } } },
  });
  for (const e of entries) if (e.sourceId) out.set(e.sourceId, e.postings.reduce((t, p) => t.plus(p.amount), ZERO));
  return out;
}

/**
 * What each investment put into each category when it was deployed: the category_allocation debits of its activation (a funded investment's
 * `investment_activation`, a reinvestment's `reinvestment`, whose debits are the new mix). By investment, then category. Never profit.
 */
export async function deployedByCategory(investmentIds: string[]): Promise<Map<string, Map<string, Prisma.Decimal>>> {
  const out = new Map<string, Map<string, Prisma.Decimal>>();
  if (investmentIds.length === 0) return out;
  const entries = await prisma.ledgerTransaction.findMany({
    where: { sourceType: "investment", idempotencyKey: { in: investmentIds.flatMap((id) => [`investment_activation:${id}`, `reinvestment:${id}`]) } },
    select: { sourceId: true, postings: { where: { direction: "debit", account: { ownerType: "category", accountType: "category_allocation" } }, select: { amount: true, account: { select: { ownerId: true } } } } },
  });
  for (const e of entries) {
    if (!e.sourceId) continue;
    const byCategory = out.get(e.sourceId) ?? new Map<string, Prisma.Decimal>();
    for (const p of e.postings) byCategory.set(p.account.ownerId, (byCategory.get(p.account.ownerId) ?? ZERO).plus(p.amount));
    out.set(e.sourceId, byCategory);
  }
  return out;
}

/** Where an activated investment's money went: the mix frozen at activation and the amounts posted then. */
export async function getSpread(userId: string, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investment = await prisma.investment.findFirst({ where: { id: investmentId, investorId: investor.id }, select: { id: true, internalRef: true } });
  if (!investment) throw new NotFoundError("Investment");

  const allocations = await prisma.investmentAllocation.findMany({ where: { investmentId }, include: { category: { select: { name: true } } } });
  if (allocations.length === 0) return { investmentId, internalRef: investment.internalRef, deployed: null, categories: [] };

  const deployedBy = (await deployedByCategory([investmentId])).get(investmentId) ?? new Map<string, Prisma.Decimal>();
  const categories = allocations
    .map((a) => ({ categoryId: a.categoryId, name: a.category.name, weight: a.weight.toFixed(4), amount: money(deployedBy.get(a.categoryId) ?? ZERO) }))
    .sort((a, b) => Number(b.amount) - Number(a.amount) || a.name.localeCompare(b.name));
  const deployed = [...deployedBy.values()].reduce((t, v) => t.plus(v), ZERO);
  return { investmentId, internalRef: investment.internalRef, deployed: money(deployed), categories };
}
