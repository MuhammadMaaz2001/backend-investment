import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { PAYMENTS_ADMIN_ROLES, PLATFORM_CURRENCY } from "../config/constants";
import { COMPLIANCE_ROLES } from "../kyc/adminService";
import { COMMITMENT_STATUSES } from "../investors/adminService";
import { deployedByCategory, readPortfolio, type InvestmentOutlook } from "../portfolio/service";
import { expectedPayoutsOf } from "../portfolio/outlook";
import { normalizeCountry } from "../lib/country";
import { dueNowWhere } from "../commissions/due";

/**
 * The numbers behind the dashboards' charts and tiles (read-only; nothing here writes anything).
 *
 * ADMIN (`GET /admin/dashboard/stats`): a section is returned only to the roles that can act on it, null otherwise - the same split as the
 * work-queue dashboard. The money sections (committed / received / pending funding, AUM by month, payouts due this quarter, the capital agents
 * introduced and the commission payable and due) are for PAYMENTS_ADMIN_ROLES; the people sections (investors by country, KYC/KYB counts, high-risk investors) for COMPLIANCE_ROLES. AUM is read from
 * ledger postings only: the month-end balance of every investor's `locked_principal` account. Nothing is computed from a profit period.
 *
 * INVESTOR (`GET /dashboard/stats`): the signed-in investor's own data and nobody else's, built on the investor read model (portfolio/service.ts),
 * so it shows only what that model shows: payouts really paid, the next payout's date and estimated range, ranges worked out from the range frozen at
 * signing. Never a rate, a split, the company's share, the buffer or an advance. Where the capital sits by category is what each running
 * investment deployed into it at activation (never profit); the payouts by month are every payout still expected, worked out as the
 * portfolio's next payout and ranges are.
 */

const ZERO = new Prisma.Decimal(0);
const UNKNOWN_COUNTRY = "unknown";
const f2 = (d: Prisma.Decimal | null | undefined) => (d ?? ZERO).toFixed(2);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const monthLabel = (d: Date) => d.toISOString().slice(0, 7);

/** The last `count` calendar months, oldest first, as `YYYY-MM`. */
export function lastMonths(now: Date, count = 12): string[] {
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i -= 1) out.push(monthLabel(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  return out;
}

/** The last day of a `YYYY-MM` month, or `now`'s day for the month still running. */
function monthEnd(month: string, now: Date): string {
  const [y, m] = month.split("-").map(Number);
  const end = new Date(Date.UTC(y, m, 0));
  return end.getTime() > now.getTime() ? isoDay(now) : isoDay(end);
}

export function quarterOf(now: Date): { start: Date; end: Date } {
  const q = Math.floor(now.getUTCMonth() / 3);
  return { start: new Date(Date.UTC(now.getUTCFullYear(), q * 3, 1)), end: new Date(Date.UTC(now.getUTCFullYear(), q * 3 + 3, 0)) };
}

const holds = (roles: string[], wanted: readonly string[]) => roles.some((r) => wanted.includes(r));

// ---------- admin ----------

async function moneyTotals() {
  const standing = await prisma.investment.aggregate({ where: { status: { in: COMMITMENT_STATUSES } }, _sum: { principal: true, amountReceived: true }, _count: { _all: true } });
  // Still to arrive: what was signed for and has not been paid in, for investments waiting on their money (not a running one, whose absorbed shortfall is the company's).
  const waiting = await prisma.$queryRaw<{ amount: Prisma.Decimal | null; investments: bigint }[]>`
    SELECT COALESCE(SUM(GREATEST(principal - COALESCE(amount_received, 0), 0)), 0) AS amount, COUNT(*) FILTER (WHERE principal > COALESCE(amount_received, 0)) AS investments
    FROM investments WHERE status IN ('docs_signed', 'pending_funding', 'funding_received', 'funding_shortfall', 'pending_approval')`;
  return {
    currency: PLATFORM_CURRENCY,
    committed: { amount: f2(standing._sum.principal), investments: standing._count._all },
    received: { amount: f2(standing._sum.amountReceived) },
    pendingFunding: { amount: f2(waiting[0]?.amount ?? null), investments: Number(waiting[0]?.investments ?? 0) },
  };
}

async function aumByMonth(now: Date) {
  const months = lastMonths(now);
  const rows = await prisma.$queryRaw<{ month: string; amount: Prisma.Decimal }[]>`
    SELECT to_char(m.month, 'YYYY-MM') AS month,
           COALESCE((
             SELECT SUM(CASE WHEN lp.direction = 'credit' THEN lp.amount ELSE -lp.amount END)
             FROM ledger_postings lp
             JOIN ledger_accounts la ON la.id = lp.account_id
             JOIN ledger_transactions lt ON lt.id = lp.transaction_id
             WHERE la.account_type = 'locked_principal' AND la.owner_type = 'investor' AND la.currency = ${PLATFORM_CURRENCY}
               AND lt.transaction_date < m.month + interval '1 month'
           ), 0) AS amount
    FROM (SELECT date_trunc('month', ${now}::timestamp) - make_interval(months => n) AS month FROM generate_series(0, 11) AS n) m
    ORDER BY m.month ASC`;
  const byMonth = new Map(rows.map((r) => [r.month, new Prisma.Decimal(r.amount)]));
  return months.map((month) => ({ month, asOf: monthEnd(month, now), amount: f2(byMonth.get(month)) }));
}

async function payoutsDueThisQuarter(now: Date) {
  const { start, end } = quarterOf(now);
  // A payout covering up to a cadence end is due the day after it: the lines due in this quarter are those whose cadence end falls from the day before it starts to the day before it ends.
  const dayBefore = (d: Date) => new Date(d.getTime() - 24 * 60 * 60 * 1000);
  const rows = await prisma.$queryRaw<{ count: bigint; amount: Prisma.Decimal | null; unpaid: bigint; unpaid_amount: Prisma.Decimal | null }[]>`
    SELECT COUNT(*) AS count, COALESCE(SUM(net_amount), 0) AS amount,
           COUNT(*) FILTER (WHERE status <> 'paid') AS unpaid, COALESCE(SUM(net_amount) FILTER (WHERE status <> 'paid'), 0) AS unpaid_amount
    FROM payouts WHERE status <> 'cancelled' AND cadence_end >= ${dayBefore(start)}::date AND cadence_end <= ${dayBefore(end)}::date`;
  const r = rows[0];
  return { quarterStart: isoDay(start), quarterEnd: isoDay(end), count: Number(r?.count ?? 0), amount: f2(r?.amount ?? null), notYetPaid: { count: Number(r?.unpaid ?? 0), amount: f2(r?.unpaid_amount ?? null) } };
}

/**
 * The capital agents introduced that is working now: the principal of every ACTIVE investment that carries an agent (frozen at commit - a
 * reinvestment carries none), against the principal of all active investments. A matured, withdrawn or early-exited investment is not counted:
 * it is no longer active capital, so the figure moves with the commission clawback rule rather than against it.
 */
async function agentIntroducedCapital() {
  const rows = await prisma.$queryRaw<{ agent_amount: Prisma.Decimal; total_amount: Prisma.Decimal; investments: bigint; investors: bigint; agents: bigint }[]>`
    SELECT COALESCE(SUM(principal) FILTER (WHERE agent_id IS NOT NULL), 0) AS agent_amount,
           COALESCE(SUM(principal), 0) AS total_amount,
           COUNT(*) FILTER (WHERE agent_id IS NOT NULL) AS investments,
           COUNT(DISTINCT investor_id) FILTER (WHERE agent_id IS NOT NULL) AS investors,
           COUNT(DISTINCT agent_id) AS agents
    FROM investments WHERE status = 'active'`;
  const r = rows[0];
  const agentAmount = new Prisma.Decimal(r?.agent_amount ?? 0);
  const total = new Prisma.Decimal(r?.total_amount ?? 0);
  return {
    currency: PLATFORM_CURRENCY,
    activePrincipal: f2(agentAmount),
    investments: Number(r?.investments ?? 0),
    investors: Number(r?.investors ?? 0),
    agents: Number(r?.agents ?? 0),
    totalActivePrincipal: f2(total),
    shareOfActivePrincipal: total.isZero() ? null : agentAmount.div(total).mul(100).toFixed(2),
  };
}

/**
 * What the company owes agents in commission, read from the commission records (the same sum the ledger's agent `commission_payable` accounts hold:
 * recorded and not yet paid, and neither paid nor taken back). `dueNow` is the part past its payable date that the next batch build picks up (or
 * that is already in the draft), by the same rule as the commission list's `dueNow=true` (commissions/due.ts); `inBatches` is the part a batch has taken to be decided or paid; `owedBack` is what agents owe the company after a
 * commission that had been paid was taken back, still to be recovered or written off.
 */
async function commissionPayable(now: Date) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [payable, due, inBatches, debts] = await Promise.all([
    prisma.commission.aggregate({ where: { status: { in: ["accrued", "pending_approval", "approved"] } }, _sum: { amount: true }, _count: { _all: true } }),
    prisma.commission.groupBy({ by: ["agentId"], where: dueNowWhere(today), _sum: { amount: true }, _count: { _all: true } }),
    prisma.commission.aggregate({ where: { status: { in: ["pending_approval", "approved"] } }, _sum: { amount: true }, _count: { _all: true } }),
    prisma.$queryRaw<{ amount: Prisma.Decimal; debts: bigint }[]>`
      SELECT COALESCE(SUM(amount - recovered_amount), 0) AS amount, COUNT(*) AS debts FROM commission_debts WHERE status = 'open'`,
  ]);
  return {
    currency: PLATFORM_CURRENCY,
    payable: { amount: f2(payable._sum.amount), commissions: payable._count._all },
    dueNow: { amount: f2(due.reduce((t, g) => t.plus(g._sum.amount ?? ZERO), ZERO)), commissions: due.reduce((t, g) => t + g._count._all, 0), agents: due.length },
    inBatches: { amount: f2(inBatches._sum.amount), commissions: inBatches._count._all },
    owedBack: { amount: f2(debts[0]?.amount ?? null), debts: Number(debts[0]?.debts ?? 0) },
  };
}

/**
 * Where an investor is, for the map: the country of residence on their KYC form (an individual), or the country of incorporation (a business).
 * Only a case that has no such answer yet (still a blank draft) falls back to the country the account was opened with. A country typed on the
 * form is free text, so it is read as an ISO code where it can be placed (lib/country.ts); a case with no country anywhere is "unknown".
 */
async function investorsByCountry() {
  const rows = await prisma.$queryRaw<{ status: string; kyc_country: string | null; profile_country: string | null }[]>`
    SELECT kp.status::text AS status,
           CASE WHEN kp.kyc_type = 'business' THEN ck.jurisdiction ELSE kp.country_of_residence END AS kyc_country,
           ip.country AS profile_country
    FROM kyc_profiles kp
    JOIN investor_profiles ip ON ip.id = kp.investor_id
    LEFT JOIN company_kyc ck ON ck.kyc_profile_id = kp.id`;
  const byCountry = new Map<string, { investors: number; approved: number }>();
  for (const r of rows) {
    const country = normalizeCountry(r.kyc_country) ?? normalizeCountry(r.profile_country) ?? UNKNOWN_COUNTRY;
    const entry = byCountry.get(country) ?? { investors: 0, approved: 0 };
    entry.investors += 1;
    if (r.status === "approved") entry.approved += 1;
    byCountry.set(country, entry);
  }
  return [...byCountry.entries()]
    .map(([country, v]) => ({ country, ...v }))
    .sort((a, b) => b.investors - a.investors || a.country.localeCompare(b.country));
}

const KYC_STATUSES = ["draft", "submitted", "under_review", "awaiting_second_approval", "approved", "rejected", "more_info_requested"] as const;

async function kycCounts() {
  const rows = await prisma.kycProfile.groupBy({ by: ["kycType", "status"], _count: { _all: true } });
  const empty = () => Object.fromEntries(KYC_STATUSES.map((s) => [s, 0])) as Record<(typeof KYC_STATUSES)[number], number>;
  const out = { individual: empty(), business: empty() };
  for (const r of rows) if (r.kycType === "individual" || r.kycType === "business") out[r.kycType][r.status] = r._count._all;
  return out;
}

export async function getAdminStats(roles: string[], now: Date = new Date()) {
  const payments = holds(roles, PAYMENTS_ADMIN_ROLES);
  const compliance = holds(roles, COMPLIANCE_ROLES);
  const [money, aum, payouts, agentCapital, commission, countries, kyc, highRisk] = await Promise.all([
    payments ? moneyTotals() : null,
    payments ? aumByMonth(now) : null,
    payments ? payoutsDueThisQuarter(now) : null,
    payments ? agentIntroducedCapital() : null,
    payments ? commissionPayable(now) : null,
    compliance ? investorsByCountry() : null,
    compliance ? kycCounts() : null,
    compliance ? prisma.kycProfile.count({ where: { riskLevel: "high" } }) : null,
  ]);
  return { generatedAt: now.toISOString(), money, aumByMonth: aum, payoutsDueThisQuarter: payouts, agentIntroducedCapital: agentCapital, commissionPayable: commission, investorsByCountry: countries, kycByStatus: kyc, highRiskInvestors: highRisk };
}

// ---------- investor ----------

async function paidByMonth(investorId: string, now: Date) {
  const months = lastMonths(now);
  const first = new Date(`${months[0]}-01T00:00:00Z`);
  const rows = await prisma.$queryRaw<{ month: string; amount: Prisma.Decimal }[]>`
    SELECT to_char(p.paid_date, 'YYYY-MM') AS month, SUM(p.net_amount) AS amount
    FROM payouts p JOIN investments i ON i.id = p.investment_id
    WHERE i.investor_id = ${investorId}::uuid AND p.status = 'paid' AND p.paid_date >= ${first}::date
    GROUP BY 1`;
  const byMonth = new Map(rows.map((r) => [r.month, new Prisma.Decimal(r.amount)]));
  return months.map((month) => ({ month, amount: f2(byMonth.get(month)) }));
}

/** The current calendar month and the `count - 1` after it, as `YYYY-MM`. */
export function nextMonths(now: Date, count = 12): string[] {
  return Array.from({ length: count }, (_, i) => monthLabel(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1))));
}

/**
 * Where the investor's running capital sits: per category, what each running investment (active, or matured with its principal not yet released
 * by a settlement) deployed into it at activation. The amounts add up to the capital locked in those investments; `share` is each one's part of
 * that total. Never profit.
 */
async function allocationByCategory(investorId: string) {
  const running = await prisma.investment.findMany({
    where: { investorId, OR: [{ status: "active" }, { status: "matured", settlements: { none: { status: "settled" } } }] },
    select: { id: true },
  });
  const byCategory = new Map<string, Prisma.Decimal>();
  for (const deployed of (await deployedByCategory(running.map((r) => r.id))).values()) {
    for (const [categoryId, amount] of deployed) byCategory.set(categoryId, (byCategory.get(categoryId) ?? ZERO).plus(amount));
  }
  const total = [...byCategory.values()].reduce((t, v) => t.plus(v), ZERO);
  const names = new Map((await prisma.category.findMany({ where: { id: { in: [...byCategory.keys()] } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]));
  return [...byCategory.entries()]
    .filter(([, amount]) => !amount.isZero())
    .map(([categoryId, amount]) => ({ categoryId, name: names.get(categoryId) ?? "", amount: f2(amount), share: amount.div(total).toFixed(4) }))
    .sort((a, b) => Number(b.amount) - Number(a.amount) || a.name.localeCompare(b.name));
}

/**
 * Every payout still expected (not only each investment's next), by the month it is expected in, for this month and the eleven after it. Each
 * payout is worked out exactly as the portfolio's next payout is, and its range as the remaining range is; one being prepared after its expected
 * day counts in this month. `amount` is the month's total only once every payout in it has been raised (its amount known), else null.
 */
function upcomingByMonth(outlooks: InvestmentOutlook[], today: Date) {
  const months = nextMonths(today);
  const rows = new Map(months.map((month) => [month, { month, min: ZERO, max: ZERO, amount: ZERO as Prisma.Decimal | null, count: 0 }]));
  for (const { input } of outlooks) {
    for (const p of expectedPayoutsOf(input)) {
      const row = rows.get(monthLabel(p.expectedDate.getTime() < today.getTime() ? today : p.expectedDate));
      if (!row) continue;
      row.min = row.min.plus(p.range.min);
      row.max = row.max.plus(p.range.max);
      row.amount = row.amount && p.amount ? row.amount.plus(p.amount) : null;
      row.count += 1;
    }
  }
  return months.map((m) => {
    const r = rows.get(m)!;
    return { month: r.month, min: f2(r.min), max: f2(r.max), amount: r.count > 0 && r.amount ? f2(r.amount) : null, count: r.count };
  });
}

export async function getInvestorStats(userId: string, now: Date = new Date()) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const { portfolio, outlooks } = await readPortfolio(userId, today);
  const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { userId }, select: { id: true, user: { select: { createdAt: true } } } });

  const upcomingPayouts = portfolio.investments
    .filter((i) => i.nextPayout)
    .map((i) => ({ investmentId: i.id, internalRef: i.internalRef, packageName: i.packageName, ...i.nextPayout! }))
    .sort((a, b) => a.expectedDate.localeCompare(b.expectedDate) || a.internalRef.localeCompare(b.internalRef));

  // Principal plus the range still to come, from the range signed for: only for an investment that pays and has that range.
  const projected = portfolio.investments
    .filter((i) => i.status === "active" && i.remaining && i.annualReturnRange) // a matured (or settled) investment is no longer heading for maturity
    .map((i) => {
      const principal = new Prisma.Decimal(i.principal);
      return { investmentId: i.id, internalRef: i.internalRef, packageName: i.packageName, maturityDate: i.maturityDate, principal: f2(principal), min: f2(principal.plus(i.remaining!.range.min)), max: f2(principal.plus(i.remaining!.range.max)) };
    });
  const sum = (key: "principal" | "min" | "max") => projected.reduce((t, p) => t.plus(p[key]), ZERO);

  return {
    asOf: portfolio.asOf,
    memberSince: isoDay(profile.user.createdAt),
    upcomingPayouts,
    upcomingByMonth: upcomingByMonth(outlooks, today),
    allocationByCategory: await allocationByCategory(profile.id),
    paidToDate: portfolio.totals.paidToDate,
    paidByMonth: await paidByMonth(profile.id, now),
    projectedAtMaturity: { investments: projected, total: { principal: f2(sum("principal")), min: f2(sum("min")), max: f2(sum("max")) } },
  };
}
