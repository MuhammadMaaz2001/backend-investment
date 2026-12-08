import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { LedgerAccount, LedgerAccountType, LedgerDirection, LedgerOwnerType } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { PLATFORM_CURRENCY } from "../config/constants";

export const DEFAULT_LEDGER_CURRENCY = PLATFORM_CURRENCY;

export interface AccountKey {
  ownerType: LedgerOwnerType;
  ownerId: string;
  accountType: LedgerAccountType;
  currency?: string;
}

function normalizeCurrency(currency?: string): string {
  return currency ?? DEFAULT_LEDGER_CURRENCY;
}

// MoneyFlow §0 "Ledger conventions" classifies every account_type by which side of a posting
// increases its natural balance — asset accounts increase on DEBIT, liability/income accounts
// increase on CREDIT. ledger_accounts.balance is stored in this "natural" sign (see
// signedDelta, below), not the raw debit-minus-credit T-account value, so an investor's
// `principal` account reads as +50000 ("we owe them $50,000"), not -50000. This is purely a
// presentation convention for the balance COLUMN — it has no bearing on whether a transaction
// balances: that check (and the DB trigger backing it) always operates on the raw postings
// (Σdebit = Σcredit), never on this classification.
//
// The 3 types MoneyFlow marks "memo/balancing (context)" have no single fixed natural side in
// the docs. Two of them are treated as debit-normal (the default, below) as a documented,
// arbitrary-but-consistent choice: `suspense` genuinely behaves asset-like in practice (it
// temporarily holds real cash the platform received but hasn't matched to an investment yet —
// MoneyFlow §2's "held in suspense" — so a debit-normal balance reads the same way an asset
// account does: how much is actually sitting there). `manual_adjustment` is a pure plug/
// correction account with no natural side at all; debit-normal here is only "pick one and be
// consistent," not a claim that it's asset-like. `profit_paid` is explicitly a
// memo/reporting-only account (MoneyFlow §9.4 — "not a posted balancing leg") that nothing in
// this engine posts to; it's listed here only so this table stays exhaustive over every
// LedgerAccountType value.
//
// `bricketx_bank_fee_expense` is NOT one of the memo/context types above — it's a genuine,
// meaningfully-accumulating EXPENSE account, debit-normal by the same convention as an asset (this
// ledger's 2-bucket scheme has no separate expense category; expenses and assets share "increases
// on debit" in standard double-entry practice too). Unlike `manual_adjustment`, it is only ever
// DEBITED — only by `bank_fee` transactions (ledger/bankFee.ts), posted by investments/activation.ts
// (a short deposit the company tops up), by payments/ (the fee Airwallex reports on an incoming
// deposit) and by refunds/ (the fee Airwallex charges on an outgoing refund); older data also holds
// the fee embedded in `shortfall_absorbed`. Its balance is a real, monotonically-growing
// running total ("how much bank-charge cost has the company absorbed, cumulatively"), never netted
// back down within the same event.
const CREDIT_NORMAL_ACCOUNT_TYPES: ReadonlySet<LedgerAccountType> = new Set<LedgerAccountType>([
  "principal",
  "locked_principal",
  "profit_accrued",
  "profit_payable",
  "withdrawable",
  "pending_withdrawal",
  "commission_payable",
  "bricketx_share",
  // The returns engine. profit_buffer is a liability to the investor, bricketx_funding is the company's own
  // money put into the pool (equity-like, credited when it goes in). payout_advance is an asset (the company's
  // claim on an investment's future excess) and so is debit-normal, like every account not listed here.
  "profit_buffer",
  "bricketx_funding",
]);

export function isCreditNormal(accountType: LedgerAccountType): boolean {
  return CREDIT_NORMAL_ACCOUNT_TYPES.has(accountType);
}

/**
 * The signed amount a single posting contributes to its account's NATURAL balance (see the
 * classification above) — positive if this posting is on the account's "increases" side,
 * negative otherwise. Used identically by both the write path (service.ts, when incrementing
 * ledger_accounts.balance) and recomputeAccountBalanceFromPostings (below), so the two can
 * never structurally disagree about what a posting is worth to a balance.
 */
export function signedDelta(accountType: LedgerAccountType, direction: LedgerDirection, amount: Prisma.Decimal): Prisma.Decimal {
  const onIncreasingSide = isCreditNormal(accountType) ? direction === "credit" : direction === "debit";
  return onIncreasingSide ? amount : amount.negated();
}

/**
 * Resolves the ledger_accounts row for (ownerType, ownerId, accountType, currency), creating it
 * if it doesn't exist yet — "created on demand" per the ledger design (see CLAUDE.md). Safe
 * under concurrency at the DATABASE level, not an application check-then-create: the unique
 * index on those four columns (schema.prisma) backs an INSERT ... ON CONFLICT DO NOTHING
 * (Prisma's createManyAndReturn + skipDuplicates). That statement never raises a unique-
 * violation error on conflict — it just inserts 0 rows — so two concurrent callers resolving
 * the SAME new account never abort each other's transaction; Postgres serializes the two
 * inserts on the index (the loser's INSERT blocks until the winner commits, then sees the
 * conflict and no-ops), and the loser's follow-up SELECT below reads back the winner's
 * already-committed row. Exactly one row is ever created, whichever caller "wins".
 *
 * Exported only for ledger/service.ts's postTransaction() to call — nothing else should create
 * a ledger_accounts row (see tests/ledger/single-writer-guard.test.ts).
 */
export async function getOrCreateAccount(tx: Prisma.TransactionClient, key: AccountKey): Promise<LedgerAccount> {
  const currency = normalizeCurrency(key.currency);

  const created = await tx.ledgerAccount.createManyAndReturn({
    data: [
      {
        id: randomUUID(),
        ownerType: key.ownerType,
        ownerId: key.ownerId,
        accountType: key.accountType,
        currency,
        balance: new Prisma.Decimal(0),
      },
    ],
    skipDuplicates: true,
  });
  if (created[0]) return created[0];

  return tx.ledgerAccount.findFirstOrThrow({
    where: { ownerType: key.ownerType, ownerId: key.ownerId, accountType: key.accountType, currency },
  });
}

export interface AccountBalance {
  accountId: string | null;
  balance: Prisma.Decimal;
}

/**
 * Reads an account's current balance — the STORED value (see CLAUDE.md's ledger-core entry for
 * why storing, kept in lockstep with postings inside the same transaction, is safe here rather
 * than recomputing from postings on every read). An account nothing has ever posted to doesn't
 * exist as a row yet ("created on demand") — that reads as balance 0 with a null accountId,
 * not an error, since "no activity yet" is a perfectly normal state.
 */
export async function getAccountBalance(key: AccountKey): Promise<AccountBalance> {
  const currency = normalizeCurrency(key.currency);
  const account = await prisma.ledgerAccount.findFirst({
    where: { ownerType: key.ownerType, ownerId: key.ownerId, accountType: key.accountType, currency },
  });
  return { accountId: account?.id ?? null, balance: account?.balance ?? new Prisma.Decimal(0) };
}

/**
 * Every posting ever made against an account, oldest first — the full paper trail behind its
 * balance. This plus each posting's transaction (included) is how "why does this investor's
 * balance say this?" gets answered from the data alone: every posting names its transaction,
 * every transaction names its source (sourceType/sourceId) and, once a business module exists,
 * the business row names the transaction back (see CLAUDE.md's ledger-core entry).
 */
export async function listAccountPostings(accountId: string) {
  return prisma.ledgerPosting.findMany({
    where: { accountId },
    include: { transaction: true },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Recomputes a balance purely from ledger_postings, independent of the stored
 * ledger_accounts.balance column — using the SAME signedDelta convention the write path uses,
 * so this is a genuine cross-check of "does the stored value match what the postings say",
 * not a different formula that happens to usually agree. Not on the normal read path (that's
 * getAccountBalance, above — one row lookup instead of scanning every posting) — this exists
 * so tests (and a future reconciliation/audit job) can prove the stored balance never drifts
 * from the postings that are supposed to back it.
 */
export async function recomputeAccountBalanceFromPostings(accountId: string): Promise<Prisma.Decimal> {
  const account = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: accountId } });
  const postings = await prisma.ledgerPosting.findMany({ where: { accountId } });
  return postings.reduce(
    (balance, p) => balance.plus(signedDelta(account.accountType, p.direction, p.amount)),
    new Prisma.Decimal(0),
  );
}
