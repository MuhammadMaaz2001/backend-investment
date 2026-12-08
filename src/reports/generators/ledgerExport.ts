import { Prisma } from "../../generated/prisma/client";
import type { LedgerAccountType, LedgerDirection, LedgerOwnerType, LedgerSourceType } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { resolveActors } from "../../lib/actors";
import { accountLabel, transactionTypeLabel } from "../../ledger/generalLedger/chart";
import { ownerKey, resolveOwners } from "../../ledger/generalLedger/owners";
import { resolveSources } from "../../ledger/generalLedger/sources";
import { PLATFORM_CURRENCY } from "../../config/constants";
import { addDays, isoDay } from "../../payouts/cadence";
import { assertRowCount } from "../files";
import { balancesAsOf, money } from "../ledgerAsOf";
import { actorName, plainWords } from "../labels";
import type { GeneratedReport, ReportPeriod } from "../types";

/**
 * Ledger export (on demand only): every posting of every transaction dated in the period, the totals by transaction type, and a trial balance by
 * owner and account type (opening at the end of the day before, the period's debits and credits, closing), all from postings. Each posting names its
 * account's owner (an investor by name and RFID, a package, a category, an agent code, or the company), its transaction's source in readable form and
 * the people who made and checked it. Remarks are written for people (CLAUDE.md) and carry no email or account number (a test holds that); the
 * idempotency key is left out.
 */

interface PostingRow {
  transaction_id: string;
  transaction_date: Date;
  type: string;
  reference: string | null;
  source_type: LedgerSourceType | null;
  source_id: string | null;
  maker: string | null;
  checker: string | null;
  remarks: string | null;
  owner_type: LedgerOwnerType;
  owner_id: string;
  account_type: LedgerAccountType;
  direction: LedgerDirection;
  amount: Prisma.Decimal;
  created_at: Date;
}

const ZERO = new Prisma.Decimal(0);

/** A transaction type in words; a manual correction says so plainly (its maker and checker are columns of the same sheet). */
const typeLabel = transactionTypeLabel;

export async function generateLedgerExport(period: ReportPeriod): Promise<GeneratedReport> {
  const endExclusive = addDays(period.end, 1);
  const [{ count }] = await prisma.$queryRaw<{ count: bigint }[]>`
    SELECT COUNT(*) AS count FROM ledger_postings lp JOIN ledger_transactions lt ON lt.id = lp.transaction_id
    WHERE lt.transaction_date >= ${period.start} AND lt.transaction_date < ${endExclusive}`;
  assertRowCount(Number(count));

  const postings = await prisma.$queryRaw<PostingRow[]>`
    SELECT lt.id AS transaction_id, lt.transaction_date, lt.type, lt.reference, lt.source_type, lt.source_id, lt.maker, lt.checker, lt.remarks,
           la.owner_type, la.owner_id, la.account_type, lp.direction, lp.amount, lp.created_at
    FROM ledger_postings lp
    JOIN ledger_transactions lt ON lt.id = lp.transaction_id
    JOIN ledger_accounts la ON la.id = lp.account_id
    WHERE lt.transaction_date >= ${period.start} AND lt.transaction_date < ${endExclusive} AND la.currency = ${PLATFORM_CURRENCY}
    ORDER BY lt.transaction_date, lt.id, lp.direction DESC, lp.created_at, lp.id`;

  const [owners, sources, actors] = await Promise.all([
    resolveOwners(prisma, postings.map((p) => ({ ownerType: p.owner_type, ownerId: p.owner_id }))),
    resolveSources(prisma, postings.map((p) => ({ sourceType: p.source_type, sourceId: p.source_id }))),
    resolveActors(prisma, postings.flatMap((p) => [p.maker, p.checker])),
  ]);
  const owner = (p: PostingRow) => owners.get(ownerKey(p.owner_type, p.owner_id))!.label;
  const source = (p: PostingRow) => (p.source_id ? (sources.get(p.source_id)?.label ?? "") : "");

  // Totals by type, and transactions whose postings do not balance (the database refuses one at commit, so this is always none).
  const byTransaction = new Map<string, { type: string; net: Prisma.Decimal; debits: Prisma.Decimal }>();
  for (const p of postings) {
    const t = byTransaction.get(p.transaction_id) ?? { type: p.type, net: ZERO, debits: ZERO };
    const amount = new Prisma.Decimal(p.amount);
    t.net = p.direction === "debit" ? t.net.plus(amount) : t.net.minus(amount);
    if (p.direction === "debit") t.debits = t.debits.plus(amount);
    byTransaction.set(p.transaction_id, t);
  }
  const byType = new Map<string, { count: number; amount: Prisma.Decimal }>();
  for (const t of byTransaction.values()) {
    const s = byType.get(t.type) ?? { count: 0, amount: ZERO };
    byType.set(t.type, { count: s.count + 1, amount: s.amount.plus(t.debits) });
  }
  const debits = postings.filter((p) => p.direction === "debit").reduce((t, p) => t.plus(p.amount), ZERO);
  const credits = postings.filter((p) => p.direction === "credit").reduce((t, p) => t.plus(p.amount), ZERO);

  const [opening, closing] = await Promise.all([balancesAsOf(addDays(period.start, -1)), balancesAsOf(period.end)]);
  const key = (ownerType: string, accountType: string) => `${ownerType}|${accountType}`;
  const trial = new Map<string, { ownerType: string; accountType: string; opening: Prisma.Decimal; debits: Prisma.Decimal; credits: Prisma.Decimal; closing: Prisma.Decimal }>();
  const entry = (ownerType: string, accountType: string) => {
    const k = key(ownerType, accountType);
    if (!trial.has(k)) trial.set(k, { ownerType, accountType, opening: ZERO, debits: ZERO, credits: ZERO, closing: ZERO });
    return trial.get(k)!;
  };
  for (const b of opening) entry(b.ownerType, b.accountType).opening = entry(b.ownerType, b.accountType).opening.plus(b.balance);
  for (const b of closing) entry(b.ownerType, b.accountType).closing = entry(b.ownerType, b.accountType).closing.plus(b.balance);
  for (const p of postings) {
    const e = entry(p.owner_type, p.account_type);
    if (p.direction === "debit") e.debits = e.debits.plus(p.amount);
    else e.credits = e.credits.plus(p.amount);
  }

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
          { measure: `Transactions dated ${isoDay(period.start)} to ${isoDay(period.end)}`, count: byTransaction.size, amount: null },
          { measure: "Postings", count: postings.length, amount: null },
          { measure: "Total debits", count: null, amount: money(debits) },
          { measure: "Total credits", count: null, amount: money(credits) },
          { measure: "Difference (debits less credits)", count: null, amount: money(debits.minus(credits)) },
          { measure: "Transactions that do not balance", count: [...byTransaction.values()].filter((t) => !t.net.isZero()).length, amount: null },
        ],
      },
      {
        name: "By type",
        columns: [
          { header: "Transaction type", key: "type", kind: "text", width: 36 },
          { header: "Transactions", key: "count", kind: "int" },
          { header: "Total debited (USD)", key: "amount", kind: "money" },
        ],
        rows: [...byType].sort(([a], [b]) => a.localeCompare(b)).map(([type, s]) => ({ type: typeLabel(type), count: s.count, amount: money(s.amount) })),
      },
      {
        name: "Trial balance",
        columns: [
          { header: "Owner", key: "ownerType", kind: "text", width: 14 },
          { header: "Account", key: "accountType", kind: "text", width: 28 },
          { header: "Opening balance", key: "opening", kind: "money" },
          { header: "Debits", key: "debits", kind: "money" },
          { header: "Credits", key: "credits", kind: "money" },
          { header: "Closing balance", key: "closing", kind: "money" },
        ],
        rows: [...trial.values()]
          .filter((t) => ![t.opening, t.debits, t.credits, t.closing].every((v) => v.isZero()))
          .sort((a, b) => a.ownerType.localeCompare(b.ownerType) || a.accountType.localeCompare(b.accountType))
          .map((t) => ({ ownerType: plainWords(t.ownerType), accountType: accountLabel(t.accountType as LedgerAccountType), opening: money(t.opening), debits: money(t.debits), credits: money(t.credits), closing: money(t.closing) })),
      },
      {
        name: "Postings",
        detail: true,
        columns: [
          { header: "Transaction date", key: "date", kind: "datetime" },
          { header: "Transaction", key: "transactionId", kind: "text", width: 38 },
          { header: "Type", key: "type", kind: "text", width: 28 },
          { header: "Reference", key: "reference", kind: "text", width: 22 },
          { header: "Source", key: "source", kind: "text", width: 26 },
          { header: "Made by", key: "maker", kind: "text", width: 22 },
          { header: "Checked by", key: "checker", kind: "text", width: 22 },
          { header: "Remarks", key: "remarks", kind: "text", width: 50 },
          { header: "Owner type", key: "ownerType", kind: "text", width: 12 },
          { header: "Owner", key: "owner", kind: "text", width: 34 },
          { header: "Account", key: "accountType", kind: "text", width: 26 },
          { header: "Debit", key: "debit", kind: "money" },
          { header: "Credit", key: "credit", kind: "money" },
          { header: "Posted at", key: "createdAt", kind: "datetime" },
        ],
        rows: postings.map((p) => ({
          date: p.transaction_date,
          transactionId: p.transaction_id,
          type: typeLabel(p.type),
          reference: p.reference ?? "",
          source: source(p),
          maker: actorName(p.maker, actors),
          checker: actorName(p.checker, actors),
          remarks: p.remarks ?? "",
          ownerType: plainWords(p.owner_type),
          owner: owner(p),
          accountType: accountLabel(p.account_type),
          debit: p.direction === "debit" ? money(new Prisma.Decimal(p.amount)) : null,
          credit: p.direction === "credit" ? money(new Prisma.Decimal(p.amount)) : null,
          createdAt: p.created_at,
        })),
      },
    ],
  };
}
