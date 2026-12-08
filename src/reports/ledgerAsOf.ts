import { Prisma } from "../generated/prisma/client";
import type { LedgerAccountType, LedgerOwnerType } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { PLATFORM_CURRENCY } from "../config/constants";
import { isCreditNormal } from "../ledger/accounts";
import { addDays } from "../payouts/cadence";

/**
 * Ledger balances AS OF the end of a day, summed from postings (the stored balance on an account is today's, so a past month cannot be read from it).
 * Each balance has its account type's natural sign, exactly as the stored one does, so for "now" the two agree.
 */

export interface BalanceRow {
  accountId: string;
  ownerType: LedgerOwnerType;
  accountType: LedgerAccountType;
  ownerId: string;
  /** In the account type's natural sign, as the stored balance is. */
  balance: Prisma.Decimal;
  /** Debits less credits: what a trial balance prints (positive in the Debit column, negative in the Credit column). */
  netDebit: Prisma.Decimal;
}

const ZERO = new Prisma.Decimal(0);

/** Every account's balance at the end of `day` (UTC): one row per account with a posting by then. */
export async function balancesAsOf(day: Date): Promise<BalanceRow[]> {
  const cutoff = addDays(day, 1);
  const rows = await prisma.$queryRaw<{ account_id: string; owner_type: LedgerOwnerType; account_type: LedgerAccountType; owner_id: string; net_debit: Prisma.Decimal }[]>`
    SELECT la.id AS account_id, la.owner_type, la.account_type, la.owner_id,
           SUM(CASE WHEN lp.direction = 'debit' THEN lp.amount ELSE -lp.amount END) AS net_debit
    FROM ledger_postings lp
    JOIN ledger_accounts la ON la.id = lp.account_id
    JOIN ledger_transactions lt ON lt.id = lp.transaction_id
    WHERE la.currency = ${PLATFORM_CURRENCY} AND lt.transaction_date < ${cutoff}
    GROUP BY la.id, la.owner_type, la.account_type, la.owner_id`;
  return rows.map((r) => {
    const netDebit = new Prisma.Decimal(r.net_debit);
    return {
      accountId: r.account_id,
      ownerType: r.owner_type,
      accountType: r.account_type,
      ownerId: r.owner_id,
      balance: isCreditNormal(r.account_type) ? netDebit.neg() : netDebit,
      netDebit,
    };
  });
}

/**
 * Capital locked per investment at a moment (postings dated before `cutoff`), with its package: a settlement's postings belong to the investment it
 * settles. The AUM report's by-package figure is the same sum.
 */
export async function lockedByInvestment(cutoff: Date): Promise<{ investmentId: string; packageId: string; amount: Prisma.Decimal }[]> {
  const rows = await prisma.$queryRaw<{ investment_id: string; package_id: string; amount: Prisma.Decimal }[]>`
    SELECT i.id AS investment_id, i.package_id AS package_id, SUM(CASE WHEN lp.direction = 'credit' THEN lp.amount ELSE -lp.amount END) AS amount
    FROM ledger_postings lp
    JOIN ledger_accounts la ON la.id = lp.account_id
    JOIN ledger_transactions lt ON lt.id = lp.transaction_id
    LEFT JOIN maturity_settlements ms ON lt.source_type = 'settlement' AND ms.id = lt.source_id
    JOIN investments i ON i.id = CASE WHEN lt.source_type = 'investment' THEN lt.source_id ELSE ms.investment_id END
    WHERE la.account_type = 'locked_principal' AND la.owner_type = 'investor' AND la.currency = ${PLATFORM_CURRENCY} AND lt.transaction_date < ${cutoff}
    GROUP BY i.id, i.package_id`;
  return rows.map((r) => ({ investmentId: r.investment_id, packageId: r.package_id, amount: new Prisma.Decimal(r.amount) }));
}

export async function lockedByPackage(cutoff: Date): Promise<Map<string, Prisma.Decimal>> {
  const out = new Map<string, Prisma.Decimal>();
  for (const r of await lockedByInvestment(cutoff)) out.set(r.packageId, (out.get(r.packageId) ?? ZERO).plus(r.amount));
  return out;
}

export function totalOf(rows: BalanceRow[], ownerType: LedgerOwnerType, accountType: LedgerAccountType): Prisma.Decimal {
  return rows.filter((r) => r.ownerType === ownerType && r.accountType === accountType).reduce((t, r) => t.plus(r.balance), ZERO);
}

/** A money figure as an Excel number (two decimals). */
export const money = (d: Prisma.Decimal | null | undefined): number => Number((d ?? ZERO).toFixed(2));
export const fmt = (d: Prisma.Decimal | null | undefined): string => (d ?? ZERO).toFixed(2);
