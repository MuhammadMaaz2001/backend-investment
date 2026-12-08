import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { LedgerAccountType, LedgerOwnerType } from "../generated/prisma/client";
import { PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID } from "../config/constants";
import { signedDelta } from "../ledger/accounts";

/**
 * Assets under management, read from the ledger and nothing else. Every figure below is the stored balance
 * of named ledger accounts (`ledger_accounts.balance`, which `ledger.service` keeps equal to the sum of the
 * account's postings), never a sum of investment rows - so each one can be followed back to postings, and a
 * test holds every figure equal to the balance it claims to come from.
 *
 * - capitalLocked   = the `locked_principal` accounts of every investor (what we owe investors whose money
 *                     is locked in: credit-normal, so a positive figure).
 * - capitalDeployed = the `category_allocation` accounts of every category (capital placed into a vertical:
 *                     debit-normal, so a positive figure).
 *   Activation posts both for the full principal and they agree at that point. Once profit is accrued the pool
 *   also holds what investors and the company are owed from it, so `reconciled` tests the whole identity below,
 *   not locked = deployed:
 *
 *       pool + advance  =  locked + accrued + payable + buffer + the company share + the company funding + withdrawable + pending withdrawal + commission payable
 *
 *   i.e. sum(category_allocation) + sum(investor payout_advance)
 *      = sum(investor locked_principal) + sum(investor profit_accrued) + sum(investor profit_payable)
 *        + sum(investor profit_buffer) + platform bricketx_share + platform bricketx_funding
 *        + sum(investor withdrawable) + sum(investor pending_withdrawal)   (principal that matured: the investor's to withdraw, or on its way out)
 *        + sum(agent commission_payable)   (commission recorded and not yet paid: owed to agents, taken from the company's share).
 *   Every posting the ledger takes keeps it true (it is the double-entry identity restricted to the accounts
 *   the pool and the returns engine touch). `difference` is the left side minus the right; `reconciled` is
 *   difference = 0. A later slice that posts to the pool (payouts, withdrawals, commission) extends it.
 * - byCategory      = each category's own `category_allocation` account.
 * - byPackage       = the `locked_principal` postings made by transactions whose source is an investment (or the settlement of
 *                     one: its principal unlock), grouped by that investment's package. The package is only a label read off the
 *                     transaction's source; the amount is posting-based. Anything not attributable that way
 *                     (a posting whose source is not an investment) is returned as `unattributed`, so the
 *                     packages plus `unattributed` always add up to capitalLocked.
 * - moneyInSuspense = the platform's `suspense` account: cash received and held aside, matched to no investor.
 */

export interface LedgerFigure {
  amount: string;
  /** Exactly which ledger balance this is. */
  source: {
    ledgerAccountType: LedgerAccountType;
    ownerType: LedgerOwnerType;
    /** How the figure is taken from those accounts. */
    measure: string;
    /** How many ledger accounts it adds up. */
    accountCount: number;
  };
}

export interface AumReport {
  currency: string;
  capitalLocked: LedgerFigure;
  capitalDeployed: LedgerFigure;
  /** The identity above, term by term, so a difference can be traced to the account that moved. */
  identity: {
    left: { capitalDeployed: string; payoutAdvance: string };
    right: { capitalLocked: string; profitAccrued: string; profitPayable: string; profitBuffer: string; bricketxShare: string; bricketxFunding: string; withdrawable: string; pendingWithdrawal: string; commissionPayable: string };
  };
  reconciled: boolean;
  difference: string;
  byCategory: { categoryId: string; name: string; amount: string; ledgerAccountId: string }[];
  byPackage: { packageId: string; name: string; amount: string }[];
  unattributed: string;
  moneyInSuspense: LedgerFigure & { ledgerAccountId: string | null };
  activeInvestors: number;
  activeInvestments: number;
}

const zero = new Prisma.Decimal(0);
const fmt = (d: Prisma.Decimal) => d.toFixed(2);

/** A plain client, or one scoped to a transaction (a correction reads the identity inside the transaction that posts it). */
export type AumDb = Prisma.TransactionClient | typeof prisma;

async function sumOf(ownerType: LedgerOwnerType, accountType: LedgerAccountType, db: AumDb = prisma, where: Prisma.LedgerAccountWhereInput = {}): Promise<LedgerFigure & { total: Prisma.Decimal }> {
  const sum = await db.ledgerAccount.aggregate({
    where: { ownerType, accountType, currency: PLATFORM_CURRENCY, ...where },
    _sum: { balance: true },
    _count: { _all: true },
  });
  const total = sum._sum.balance ?? zero;
  return {
    total,
    amount: fmt(total),
    source: { ledgerAccountType: accountType, ownerType, measure: "sum of the account balances", accountCount: sum._count._all },
  };
}

/** The sums of the accounts the identity is made of, each with where it came from. */
export async function readAumFigures(db: AumDb = prisma) {
  const [locked, deployed, accrued, payable, buffer, advance, share, funding, withdrawable, pendingWithdrawal, commissionPayable] = await Promise.all([
    sumOf("investor", "locked_principal", db),
    sumOf("category", "category_allocation", db),
    sumOf("investor", "profit_accrued", db),
    sumOf("investor", "profit_payable", db),
    sumOf("investor", "profit_buffer", db),
    sumOf("investor", "payout_advance", db),
    sumOf("platform", "bricketx_share", db),
    sumOf("platform", "bricketx_funding", db),
    sumOf("investor", "withdrawable", db),
    sumOf("investor", "pending_withdrawal", db),
    sumOf("agent", "commission_payable", db),
  ]);
  return { locked, deployed, accrued, payable, buffer, advance, share, funding, withdrawable, pendingWithdrawal, commissionPayable };
}

export type AumFigures = Awaited<ReturnType<typeof readAumFigures>>;
type AumTotals = { [K in keyof AumFigures]: { total: Prisma.Decimal } };

/** The identity from the totals: pool + advance = locked + accrued + payable + buffer + the company share + the company funding + withdrawable + pending withdrawal + commission payable. */
export function aumIdentityOf(f: AumTotals): { left: Prisma.Decimal; right: Prisma.Decimal; difference: Prisma.Decimal } {
  const left = f.deployed.total.plus(f.advance.total);
  const right = f.locked.total.plus(f.accrued.total).plus(f.payable.total).plus(f.buffer.total).plus(f.share.total).plus(f.funding.total).plus(f.withdrawable.total).plus(f.pendingWithdrawal.total).plus(f.commissionPayable.total);
  return { left, right, difference: left.minus(right) };
}

/** The reconciliation difference right now, read the way the dashboard reads it (`computeAum().difference`, unformatted). */
export async function readAumDifference(db: AumDb = prisma): Promise<Prisma.Decimal> {
  return aumIdentityOf(await readAumFigures(db)).difference;
}

const IDENTITY_TERMS: Readonly<Record<string, keyof AumFigures>> = {
  "investor:locked_principal": "locked",
  "category:category_allocation": "deployed",
  "investor:profit_accrued": "accrued",
  "investor:profit_payable": "payable",
  "investor:profit_buffer": "buffer",
  "investor:payout_advance": "advance",
  "platform:bricketx_share": "share",
  "platform:bricketx_funding": "funding",
  "investor:withdrawable": "withdrawable",
  "investor:pending_withdrawal": "pendingWithdrawal",
  "agent:commission_payable": "commissionPayable",
};

/**
 * What the difference is now and what it would be if these postings were made, without making them: each posting moves the total of the
 * identity account it touches by its natural-sign amount (ledger/accounts.ts `signedDelta`, the rule the ledger applies to a balance). A posting to
 * an account that is not a term of the identity changes nothing here.
 */
export async function aumDifferenceAfter(
  postings: { ownerType: LedgerOwnerType; accountType: LedgerAccountType; direction: "debit" | "credit"; amount: Prisma.Decimal }[],
  db: AumDb = prisma,
): Promise<{ before: Prisma.Decimal; after: Prisma.Decimal }> {
  const figures = await readAumFigures(db);
  const totals = Object.fromEntries(Object.entries(figures).map(([k, v]) => [k, { total: v.total }])) as AumTotals;
  const before = aumIdentityOf(totals).difference;
  for (const p of postings) {
    const term = IDENTITY_TERMS[`${p.ownerType}:${p.accountType}`];
    if (term) totals[term] = { total: totals[term].total.plus(signedDelta(p.accountType, p.direction, p.amount)) };
  }
  return { before, after: aumIdentityOf(totals).difference };
}

/**
 * The identity from balances read some other way (the general ledger's trial balance reads them as of a day, from postings): the same terms, in the
 * same shape as `computeAum()`'s `identity`, `reconciled` and `difference`. For today it equals the dashboard's.
 */
export function aumIdentityFromBalances(rows: { ownerType: LedgerOwnerType; accountType: LedgerAccountType; balance: Prisma.Decimal }[]) {
  const totals = Object.fromEntries(Object.values(IDENTITY_TERMS).map((k) => [k, { total: zero }])) as AumTotals;
  for (const r of rows) {
    const term = IDENTITY_TERMS[`${r.ownerType}:${r.accountType}`];
    if (term) totals[term] = { total: totals[term].total.plus(r.balance) };
  }
  const { left, right, difference } = aumIdentityOf(totals);
  const t = (k: keyof AumFigures) => fmt(totals[k].total);
  return {
    identity: {
      left: { capitalDeployed: t("deployed"), payoutAdvance: t("advance") },
      right: { capitalLocked: t("locked"), profitAccrued: t("accrued"), profitPayable: t("payable"), profitBuffer: t("buffer"), bricketxShare: t("share"), bricketxFunding: t("funding"), withdrawable: t("withdrawable"), pendingWithdrawal: t("pendingWithdrawal"), commissionPayable: t("commissionPayable") },
    },
    reconciled: left.equals(right),
    difference: fmt(difference),
  };
}

export async function computeAum(): Promise<AumReport> {
  const [figures, categoryAccounts, packageRows, suspenseAccount, activeInvestors, activeInvestments] = await Promise.all([
    readAumFigures(),
    prisma.ledgerAccount.findMany({ where: { ownerType: "category", accountType: "category_allocation", currency: PLATFORM_CURRENCY } }),
    // locked_principal is credit-normal, so a credit adds to the balance and a debit takes from it.
    prisma.$queryRaw<{ packageId: string; amount: Prisma.Decimal }[]>`
      SELECT i.package_id AS "packageId",
             SUM(CASE WHEN lp.direction = 'credit' THEN lp.amount ELSE -lp.amount END) AS "amount"
      FROM ledger_postings lp
      JOIN ledger_accounts la ON la.id = lp.account_id
      JOIN ledger_transactions lt ON lt.id = lp.transaction_id
      LEFT JOIN maturity_settlements ms ON lt.source_type = 'settlement' AND ms.id = lt.source_id
      JOIN investments i ON i.id = CASE WHEN lt.source_type = 'investment' THEN lt.source_id ELSE ms.investment_id END
      WHERE la.account_type = 'locked_principal' AND la.owner_type = 'investor' AND la.currency = ${PLATFORM_CURRENCY}
      GROUP BY i.package_id
    `,
    prisma.ledgerAccount.findFirst({
      where: { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense", currency: PLATFORM_CURRENCY },
    }),
    prisma.investment.groupBy({ by: ["investorId"], where: { status: "active" } }).then((rows) => rows.length),
    prisma.investment.count({ where: { status: "active" } }),
  ]);

  const { locked, deployed, advance, share, accrued, payable, buffer, funding, withdrawable, pendingWithdrawal, commissionPayable } = figures;

  const [categories, packages] = await Promise.all([
    prisma.category.findMany({ where: { id: { in: categoryAccounts.map((a) => a.ownerId) } }, select: { id: true, name: true } }),
    prisma.package.findMany({ where: { id: { in: packageRows.map((r) => r.packageId) } }, select: { id: true, name: true } }),
  ]);
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const packageName = new Map(packages.map((p) => [p.id, p.name]));

  const byPackage = packageRows
    .map((r) => ({ packageId: r.packageId, name: packageName.get(r.packageId) ?? "Unknown package", total: new Prisma.Decimal(r.amount) }))
    .filter((r) => !r.total.isZero())
    .sort((a, b) => b.total.comparedTo(a.total) || a.name.localeCompare(b.name));
  const attributed = byPackage.reduce((sum, r) => sum.plus(r.total), zero);

  const { left, right } = aumIdentityOf(figures);

  return {
    currency: PLATFORM_CURRENCY,
    capitalLocked: { amount: locked.amount, source: locked.source },
    capitalDeployed: { amount: deployed.amount, source: deployed.source },
    identity: {
      left: { capitalDeployed: deployed.amount, payoutAdvance: advance.amount },
      right: { capitalLocked: locked.amount, profitAccrued: accrued.amount, profitPayable: payable.amount, profitBuffer: buffer.amount, bricketxShare: share.amount, bricketxFunding: funding.amount, withdrawable: withdrawable.amount, pendingWithdrawal: pendingWithdrawal.amount, commissionPayable: commissionPayable.amount },
    },
    reconciled: left.equals(right),
    difference: fmt(left.minus(right)),
    byCategory: categoryAccounts
      .map((a) => ({ categoryId: a.ownerId, name: categoryName.get(a.ownerId) ?? "Unknown category", amount: fmt(a.balance), ledgerAccountId: a.id, balance: a.balance }))
      .sort((a, b) => b.balance.comparedTo(a.balance) || a.name.localeCompare(b.name))
      .map(({ balance: _balance, ...row }) => row),
    byPackage: byPackage.map((r) => ({ packageId: r.packageId, name: r.name, amount: fmt(r.total) })),
    unattributed: fmt(locked.total.minus(attributed)),
    moneyInSuspense: {
      amount: fmt(suspenseAccount?.balance ?? zero),
      ledgerAccountId: suspenseAccount?.id ?? null,
      source: { ledgerAccountType: "suspense", ownerType: "platform", measure: "the account's balance", accountCount: suspenseAccount ? 1 : 0 },
    },
    activeInvestors,
    activeInvestments,
  };
}
