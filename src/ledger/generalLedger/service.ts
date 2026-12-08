import { Prisma } from "../../generated/prisma/client";
import type { LedgerAccount, LedgerAccountType, LedgerOwnerType, LedgerSourceType } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { resolveActors } from "../../lib/actors";
import { containsPattern } from "../../lib/likePattern";
import { NotFoundError } from "../../errors/AppError";
import { PLATFORM_CURRENCY, SYSTEM_ACTOR_ID } from "../../config/constants";
import { addDays } from "../../payouts/cadence";
import { balancesAsOf } from "../../reports/ledgerAsOf";
import { aumIdentityFromBalances } from "../../dashboard/aum";
import { isCreditNormal } from "../accounts";
import { ACCOUNT_CHART, ACCOUNT_CLASSES, CLASS_LABELS, accountLabel, accountTypesOf, chartRank, classOf, debitCreditOf, netDebitOf, normalSideOf, transactionTypeLabel, type AccountClass } from "./chart";
import { ownerKey, resolveOwners, type OwnerRef } from "./owners";
import { resolveSources, type SourceRef } from "./sources";
import type { AccountPostingsQuery, JournalQuery, ListAccountsQuery, TrialBalanceQuery } from "./schema";
import { BRAND } from "../../config/brand";

/**
 * The general ledger, read-only (nothing here writes; ledger.service is the only writer): the chart of accounts with stored balances, the journal,
 * one account's postings with a running balance, and the trial balance as of a day from postings (reports/ledgerAsOf.ts, the reports' own rule).
 * A day is a UTC calendar day and a transaction counts on its `transaction_date`, the moment it was posted.
 */

const ZERO = new Prisma.Decimal(0);
const fmt = (d: Prisma.Decimal) => d.toFixed(2);
const dayStart = (day: string) => new Date(`${day}T00:00:00Z`);
const todayUtc = () => new Date().toISOString().slice(0, 10);
const ALL_ACCOUNT_TYPES = Object.keys(ACCOUNT_CHART) as LedgerAccountType[];
const CREDIT_NORMAL_TYPES = ALL_ACCOUNT_TYPES.filter(isCreditNormal);

/** An administrator as the general ledger names one: id and name, never an email. */
async function glActors(ids: (string | null)[]) {
  const actors = await resolveActors(prisma, ids);
  return (id: string | null) => (id ? { id, name: actors.get(id)?.name ?? "An administrator" } : null);
}

function accountRef(account: Pick<LedgerAccount, "id" | "ownerType" | "ownerId" | "accountType">, owners: Map<string, OwnerRef>) {
  return {
    id: account.id,
    accountType: account.accountType,
    label: accountLabel(account.accountType),
    class: classOf(account.accountType),
    normalSide: normalSideOf(account.accountType),
    owner: owners.get(ownerKey(account.ownerType, account.ownerId))!,
  };
}

const sourceOf = (sources: Map<string, SourceRef>, sourceId: string | null) => (sourceId ? (sources.get(sourceId) ?? null) : null);

interface ClassAccumulator {
  accountCount: number;
  balance: Prisma.Decimal;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
}

function classTotals(acc: Map<AccountClass, ClassAccumulator>) {
  return ACCOUNT_CLASSES.map((cls) => {
    const t = acc.get(cls) ?? { accountCount: 0, balance: ZERO, debit: ZERO, credit: ZERO };
    return { class: cls, label: CLASS_LABELS[cls], normalSide: normalSideOf(accountTypesOf(cls)[0]), accountCount: t.accountCount, balance: fmt(t.balance), debit: fmt(t.debit), credit: fmt(t.credit) };
  });
}

// ---------- Chart of accounts ----------

/** debits less credits for an account row, from its stored natural-sign balance. */
const NET_DEBIT_SQL = Prisma.sql`(CASE WHEN la.account_type::text IN (${Prisma.join(CREDIT_NORMAL_TYPES)}) THEN -la.balance ELSE la.balance END)`;
const CHART_RANK_SQL = Prisma.sql`(CASE la.account_type::text ${Prisma.join(ALL_ACCOUNT_TYPES.map((t) => Prisma.sql`WHEN ${t} THEN ${chartRank(t)}::int`), " ")} END)`;
const OWNER_NAME_SQL = Prisma.sql`COALESCE(ip.full_name, p.name, c.name, au.display_name, ap.agent_code, '')`;
const OWNER_JOINS = Prisma.sql`
  LEFT JOIN investor_profiles ip ON la.owner_type = 'investor' AND ip.id = la.owner_id
  LEFT JOIN packages p ON la.owner_type = 'package' AND p.id = la.owner_id
  LEFT JOIN categories c ON la.owner_type = 'category' AND c.id = la.owner_id
  LEFT JOIN agent_profiles ap ON la.owner_type = 'agent' AND ap.id = la.owner_id
  LEFT JOIN users au ON au.id = ap.user_id`;

function accountConditions(query: Partial<ListAccountsQuery>): Prisma.Sql {
  const conditions: Prisma.Sql[] = [Prisma.sql`la.currency = ${PLATFORM_CURRENCY}`];
  if (query.class) conditions.push(Prisma.sql`la.account_type::text IN (${Prisma.join(accountTypesOf(query.class))})`);
  if (query.ownerType) conditions.push(Prisma.sql`la.owner_type::text = ${query.ownerType}`);
  if (query.accountType) conditions.push(Prisma.sql`la.account_type::text = ${query.accountType}`);
  if (query.hideZero === "true") conditions.push(Prisma.sql`la.balance <> 0`);
  if (query.search) {
    const pattern = containsPattern(query.search);
    conditions.push(
      Prisma.sql`(ip.full_name ILIKE ${pattern} OR ip.investor_rfid ILIKE ${pattern} OR p.name ILIKE ${pattern} OR c.name ILIKE ${pattern}
                  OR ap.agent_code ILIKE ${pattern} OR au.display_name ILIKE ${pattern} OR (la.owner_type = 'platform' AND ${BRAND.companyLabel}::text ILIKE ${pattern}))`,
    );
  }
  return Prisma.join(conditions, " AND ");
}

async function totalsByType(where: Prisma.Sql) {
  const rows = await prisma.$queryRaw<{ account_type: LedgerAccountType; accounts: bigint; balance: Prisma.Decimal; debit: Prisma.Decimal; credit: Prisma.Decimal }[]>`
    SELECT la.account_type::text AS account_type, COUNT(*) AS accounts, COALESCE(SUM(la.balance), 0) AS balance,
           COALESCE(SUM(GREATEST(${NET_DEBIT_SQL}, 0)), 0) AS debit, COALESCE(SUM(GREATEST(-${NET_DEBIT_SQL}, 0)), 0) AS credit
    FROM ledger_accounts la ${OWNER_JOINS}
    WHERE ${where}
    GROUP BY la.account_type`;
  const byClass = new Map<AccountClass, ClassAccumulator>();
  for (const r of rows) {
    const cls = classOf(r.account_type);
    const t = byClass.get(cls) ?? { accountCount: 0, balance: ZERO, debit: ZERO, credit: ZERO };
    byClass.set(cls, { accountCount: t.accountCount + Number(r.accounts), balance: t.balance.plus(r.balance), debit: t.debit.plus(r.debit), credit: t.credit.plus(r.credit) });
  }
  return byClass;
}

export async function listAccounts(query: ListAccountsQuery, viewerRoles: readonly string[]) {
  const readAt = new Date();
  const where = accountConditions(query);
  const [filtered, everything, rows] = await Promise.all([
    totalsByType(where),
    totalsByType(accountConditions({})),
    prisma.$queryRaw<{ id: string; owner_type: LedgerOwnerType; owner_id: string; account_type: LedgerAccountType; balance: Prisma.Decimal; last_posted_at: Date | null }[]>`
      SELECT la.id, la.owner_type::text AS owner_type, la.owner_id, la.account_type::text AS account_type, la.balance,
             (SELECT MAX(lp.created_at) FROM ledger_postings lp WHERE lp.account_id = la.id) AS last_posted_at
      FROM ledger_accounts la ${OWNER_JOINS}
      WHERE ${where}
      ORDER BY ${CHART_RANK_SQL}, la.owner_type, ${OWNER_NAME_SQL}, la.id
      LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
  ]);
  const owners = await resolveOwners(prisma, rows.map((r) => ({ ownerType: r.owner_type, ownerId: r.owner_id })), viewerRoles);

  const all = [...everything.values()];
  const debit = all.reduce((t, c) => t.plus(c.debit), ZERO);
  const credit = all.reduce((t, c) => t.plus(c.credit), ZERO);
  return {
    currency: PLATFORM_CURRENCY,
    readAt: readAt.toISOString(),
    classes: classTotals(filtered),
    accounts: rows.map((r) => {
      const balance = new Prisma.Decimal(r.balance);
      const columns = debitCreditOf(netDebitOf(r.account_type, balance));
      return {
        ...accountRef({ id: r.id, ownerType: r.owner_type, ownerId: r.owner_id, accountType: r.account_type }, owners),
        balance: fmt(balance),
        debit: fmt(columns.debit),
        credit: fmt(columns.credit),
        lastPostedAt: r.last_posted_at ? r.last_posted_at.toISOString() : null,
      };
    }),
    ledgerCheck: { debit: fmt(debit), credit: fmt(credit), balanced: debit.equals(credit) },
    page: query.page,
    pageSize: query.pageSize,
    total: [...filtered.values()].reduce((t, c) => t + c.accountCount, 0),
  };
}

// ---------- Journal ----------

export async function listJournal(query: JournalQuery, viewerRoles: readonly string[]) {
  const where: Prisma.LedgerTransactionWhereInput = {
    ...(query.from || query.to ? { transactionDate: { ...(query.from ? { gte: dayStart(query.from) } : {}), ...(query.to ? { lt: addDays(dayStart(query.to), 1) } : {}) } } : {}),
    ...(query.type ? { type: { in: query.type } } : {}),
    ...(query.sourceType ? { sourceType: { in: query.sourceType as LedgerSourceType[] } } : {}),
    ...(query.sourceId ? { sourceId: query.sourceId } : {}),
    ...(query.reference ? { reference: { contains: query.reference, mode: "insensitive" } } : {}),
    ...(query.maker ? { maker: query.maker === "system" ? null : query.maker } : {}),
    ...(query.checker ? { checker: query.checker === "system" ? null : query.checker } : {}),
    ...(query.accountId ? { postings: { some: { accountId: query.accountId } } } : {}),
  };
  const [rows, total, sums] = await Promise.all([
    prisma.ledgerTransaction.findMany({
      where,
      include: { postings: { include: { account: { select: { id: true, ownerType: true, ownerId: true, accountType: true } } } } },
      orderBy: [{ transactionDate: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.ledgerTransaction.count({ where }),
    prisma.ledgerPosting.groupBy({ by: ["direction"], where: { transaction: where }, _sum: { amount: true } }),
  ]);
  const accounts = rows.flatMap((r) => r.postings.map((p) => p.account));
  const [owners, sources, actor] = await Promise.all([
    resolveOwners(prisma, accounts, viewerRoles),
    resolveSources(prisma, rows),
    glActors(rows.flatMap((r) => [r.maker, r.checker])),
  ]);
  const sumOf = (direction: "debit" | "credit") => sums.find((s) => s.direction === direction)?._sum.amount ?? ZERO;

  return {
    currency: PLATFORM_CURRENCY,
    transactions: rows.map((r) => {
      const postings = [...r.postings].sort((a, b) => (a.direction === b.direction ? chartRank(a.account.accountType) - chartRank(b.account.accountType) || a.id.localeCompare(b.id) : a.direction === "debit" ? -1 : 1));
      const total = (direction: "debit" | "credit") => postings.filter((p) => p.direction === direction).reduce((t, p) => t.plus(p.amount), ZERO);
      return {
        id: r.id,
        type: r.type,
        typeLabel: transactionTypeLabel(r.type),
        reference: r.reference,
        transactionDate: r.transactionDate.toISOString(),
        createdAt: r.createdAt.toISOString(),
        remarks: r.remarks,
        source: sourceOf(sources, r.sourceId),
        maker: actor(r.maker),
        checker: actor(r.checker),
        postings: postings.map((p) => ({
          id: p.id,
          account: accountRef(p.account, owners),
          debit: p.direction === "debit" ? fmt(p.amount) : null,
          credit: p.direction === "credit" ? fmt(p.amount) : null,
        })),
        totals: { debit: fmt(total("debit")), credit: fmt(total("credit")) },
      };
    }),
    totals: { debit: fmt(sumOf("debit")), credit: fmt(sumOf("credit")) },
    page: query.page,
    pageSize: query.pageSize,
    total,
  };
}

// ---------- One account's postings ----------

export async function listAccountPostingsWithBalance(accountId: string, query: AccountPostingsQuery, viewerRoles: readonly string[]) {
  const account = await prisma.ledgerAccount.findUnique({ where: { id: accountId } });
  if (!account) throw new NotFoundError("Ledger account");

  const to = query.to ?? todayUtc();
  const endExclusive = addDays(dayStart(to), 1);
  const start = query.from ? dayStart(query.from) : null;
  const side = normalSideOf(account.accountType);
  // A posting's effect on the balance, in the account's natural sign.
  const signed = Prisma.sql`(CASE WHEN lp.direction::text = ${side} THEN lp.amount ELSE -lp.amount END)`;
  const inPeriod = Prisma.sql`lp.account_id = ${accountId}::uuid AND lt.transaction_date < ${endExclusive} ${start ? Prisma.sql`AND lt.transaction_date >= ${start}` : Prisma.empty}`;

  const [[opening], [period], rows] = await Promise.all([
    start
      ? prisma.$queryRaw<{ balance: Prisma.Decimal | null }[]>`
          SELECT SUM(${signed}) AS balance FROM ledger_postings lp JOIN ledger_transactions lt ON lt.id = lp.transaction_id
          WHERE lp.account_id = ${accountId}::uuid AND lt.transaction_date < ${start}`
      : Promise.resolve([{ balance: null }]),
    prisma.$queryRaw<{ postings: bigint; debit: Prisma.Decimal | null; credit: Prisma.Decimal | null; net: Prisma.Decimal | null }[]>`
      SELECT COUNT(*) AS postings, SUM(lp.amount) FILTER (WHERE lp.direction = 'debit') AS debit, SUM(lp.amount) FILTER (WHERE lp.direction = 'credit') AS credit,
             SUM(${signed}) AS net
      FROM ledger_postings lp JOIN ledger_transactions lt ON lt.id = lp.transaction_id
      WHERE ${inPeriod}`,
    // The window runs over the whole period before LIMIT takes the page, so every page's running balance is right.
    prisma.$queryRaw<{ id: string; direction: "debit" | "credit"; amount: Prisma.Decimal; transaction_id: string; transaction_date: Date; type: string; reference: string | null; remarks: string | null; source_type: LedgerSourceType | null; source_id: string | null; running: Prisma.Decimal }[]>`
      SELECT lp.id, lp.direction::text AS direction, lp.amount, lt.id AS transaction_id, lt.transaction_date, lt.type, lt.reference, lt.remarks,
             lt.source_type::text AS source_type, lt.source_id,
             SUM(${signed}) OVER (ORDER BY lt.transaction_date, lt.created_at, lp.created_at, lp.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running
      FROM ledger_postings lp JOIN ledger_transactions lt ON lt.id = lp.transaction_id
      WHERE ${inPeriod}
      ORDER BY lt.transaction_date, lt.created_at, lp.created_at, lp.id
      LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
  ]);
  const openingBalance = new Prisma.Decimal(opening.balance ?? 0);
  const [owners, sources] = await Promise.all([resolveOwners(prisma, [account], viewerRoles), resolveSources(prisma, rows.map((r) => ({ sourceType: r.source_type, sourceId: r.source_id })))]);

  return {
    currency: PLATFORM_CURRENCY,
    account: { ...accountRef(account, owners), balance: fmt(account.balance) },
    from: query.from ?? null,
    to,
    openingBalance: fmt(openingBalance),
    closingBalance: fmt(openingBalance.plus(period.net ?? 0)),
    periodTotals: { debit: fmt(new Prisma.Decimal(period.debit ?? 0)), credit: fmt(new Prisma.Decimal(period.credit ?? 0)) },
    postings: rows.map((r) => ({
      id: r.id,
      transactionId: r.transaction_id,
      transactionDate: r.transaction_date.toISOString(),
      type: r.type,
      typeLabel: transactionTypeLabel(r.type),
      reference: r.reference,
      remarks: r.remarks,
      source: sourceOf(sources, r.source_id),
      debit: r.direction === "debit" ? fmt(new Prisma.Decimal(r.amount)) : null,
      credit: r.direction === "credit" ? fmt(new Prisma.Decimal(r.amount)) : null,
      runningBalance: fmt(openingBalance.plus(r.running)),
    })),
    page: query.page,
    pageSize: query.pageSize,
    total: Number(period.postings),
  };
}

// ---------- Trial balance ----------

export async function trialBalance(query: TrialBalanceQuery, viewerRoles: readonly string[]) {
  const readAt = new Date();
  const asOf = query.asOf ?? todayUtc();
  const balances = await balancesAsOf(dayStart(asOf));
  const withBalance = balances.filter((b) => !b.netDebit.isZero());
  const owners = await resolveOwners(prisma, withBalance, viewerRoles);

  const rows = withBalance
    .map((b) => ({ b, owner: owners.get(ownerKey(b.ownerType, b.ownerId))! }))
    .sort((x, y) => chartRank(x.b.accountType) - chartRank(y.b.accountType) || x.b.ownerType.localeCompare(y.b.ownerType) || x.owner.label.localeCompare(y.owner.label) || x.b.accountId.localeCompare(y.b.accountId));

  const byClass = new Map<AccountClass, ClassAccumulator>();
  let debit = ZERO;
  let credit = ZERO;
  for (const { b } of rows) {
    const columns = debitCreditOf(b.netDebit);
    debit = debit.plus(columns.debit);
    credit = credit.plus(columns.credit);
    const cls = classOf(b.accountType);
    const t = byClass.get(cls) ?? { accountCount: 0, balance: ZERO, debit: ZERO, credit: ZERO };
    byClass.set(cls, { accountCount: t.accountCount + 1, balance: t.balance.plus(b.balance), debit: t.debit.plus(columns.debit), credit: t.credit.plus(columns.credit) });
  }

  // Today only: what the postings say against what the ledger stores. An account the postings do not reach must store zero.
  let storedBalances: { mismatches: number } | null = null;
  if (asOf === todayUtc()) {
    const fromPostings = new Map(balances.map((b) => [b.accountId, b.balance]));
    const stored = await prisma.ledgerAccount.findMany({ where: { currency: PLATFORM_CURRENCY }, select: { id: true, balance: true } });
    storedBalances = { mismatches: stored.filter((a) => !a.balance.equals(fromPostings.get(a.id) ?? ZERO)).length };
  }

  const start = (query.page - 1) * query.pageSize;
  return {
    currency: PLATFORM_CURRENCY,
    asOf,
    readAt: readAt.toISOString(),
    classes: classTotals(byClass).map(({ accountCount: _count, balance: _balance, ...c }) => c),
    rows: rows.slice(start, start + query.pageSize).map(({ b }) => {
      const columns = debitCreditOf(b.netDebit);
      return {
        account: accountRef({ id: b.accountId, ownerType: b.ownerType, ownerId: b.ownerId, accountType: b.accountType }, owners),
        balance: fmt(b.balance),
        debit: fmt(columns.debit),
        credit: fmt(columns.credit),
      };
    }),
    totals: { debit: fmt(debit), credit: fmt(credit), difference: fmt(debit.minus(credit)) },
    storedBalances,
    aum: aumIdentityFromBalances(balances),
    page: query.page,
    pageSize: query.pageSize,
    total: rows.length,
  };
}

/** Every transaction type that exists in the ledger, with its plain label, for the journal's type filter. */
export async function listJournalTypes() {
  const rows = await prisma.ledgerTransaction.findMany({ distinct: ["type"], select: { type: true } });
  const types = rows.map((r) => ({ type: r.type, label: transactionTypeLabel(r.type) }));
  types.sort((a, b) => a.label.localeCompare(b.label) || a.type.localeCompare(b.type));
  return { types };
}

/** Every administrator recorded as maker or checker on any booking, as {id, name}, sorted by name, for the journal's maker and checker pickers. */
export async function listJournalPeople() {
  const [makers, checkers] = await Promise.all([
    prisma.ledgerTransaction.findMany({ where: { maker: { not: null } }, distinct: ["maker"], select: { maker: true } }),
    prisma.ledgerTransaction.findMany({ where: { checker: { not: null } }, distinct: ["checker"], select: { checker: true } }),
  ]);
  const ids = [...new Set([...makers.map((r) => r.maker!), ...checkers.map((r) => r.checker!)])].filter((id) => id !== SYSTEM_ACTOR_ID);
  const actor = await glActors(ids);
  const people = ids.map((id) => actor(id)!);
  people.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { people };
}
