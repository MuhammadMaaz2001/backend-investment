import { Prisma } from "../../generated/prisma/client";
import type { LedgerAccountType } from "../../generated/prisma/client";
import { isCreditNormal } from "../accounts";
import { BRAND } from "../../config/brand";

/**
 * The chart of accounts: every account type's class and its name in words, in ONE table. A `Record` over the enum, so a new account type does not
 * compile until it is placed here. Each class holds accounts of one normal side only (ledger/accounts.ts `isCreditNormal`), so a class total in that
 * side's sign is meaningful. Used by the general-ledger reads and the ledger export report.
 */

export const ACCOUNT_CLASSES = ["assets", "investor_liabilities", "agent_liabilities", "bricketx_equity", "expense", "suspense_memo"] as const;
export type AccountClass = (typeof ACCOUNT_CLASSES)[number];

export const CLASS_LABELS: Readonly<Record<AccountClass, string>> = {
  assets: "Assets and deployed cash",
  investor_liabilities: "Owed to investors",
  agent_liabilities: "Owed to agents",
  bricketx_equity: `${BRAND.companyLabel} income and equity`,
  expense: "Expenses",
  suspense_memo: "Suspense and memo",
};

export const ACCOUNT_CHART: Readonly<Record<LedgerAccountType, { class: AccountClass; label: string }>> = {
  category_allocation: { class: "assets", label: "Capital allocation" },
  payout_advance: { class: "assets", label: "Payout advance" },
  pending_deposit: { class: "assets", label: "Deposit not yet deployed" },
  principal: { class: "investor_liabilities", label: "Principal before activation" },
  locked_principal: { class: "investor_liabilities", label: "Locked principal" },
  profit_accrued: { class: "investor_liabilities", label: "Profit accrued" },
  profit_payable: { class: "investor_liabilities", label: "Profit payable" },
  profit_buffer: { class: "investor_liabilities", label: "Profit buffer" },
  withdrawable: { class: "investor_liabilities", label: "Withdrawable" },
  pending_withdrawal: { class: "investor_liabilities", label: "Withdrawal in progress" },
  commission_payable: { class: "agent_liabilities", label: "Commission payable" },
  bricketx_share: { class: "bricketx_equity", label: `${BRAND.companyLabel}'s share` },
  bricketx_funding: { class: "bricketx_equity", label: `${BRAND.companyLabel} funding` },
  bricketx_bank_fee_expense: { class: "expense", label: `Bank fees borne by ${BRAND.company}` },
  suspense: { class: "suspense_memo", label: "Suspense" },
  manual_adjustment: { class: "suspense_memo", label: "Balancing adjustment" },
  profit_paid: { class: "suspense_memo", label: "Profit paid (memo)" },
  package_capital: { class: "suspense_memo", label: "Package capital (memo)" },
};

export const classOf = (accountType: LedgerAccountType): AccountClass => ACCOUNT_CHART[accountType].class;
export const accountLabel = (accountType: LedgerAccountType): string => ACCOUNT_CHART[accountType].label;
export const normalSideOf = (accountType: LedgerAccountType): "debit" | "credit" => (isCreditNormal(accountType) ? "credit" : "debit");

/** The account types of one class, in the table's order. */
export const accountTypesOf = (cls: AccountClass): LedgerAccountType[] => (Object.keys(ACCOUNT_CHART) as LedgerAccountType[]).filter((t) => ACCOUNT_CHART[t].class === cls);

/** Where an account type sorts: by class, then by its place in the table. */
export const chartRank = (accountType: LedgerAccountType): number =>
  ACCOUNT_CLASSES.indexOf(classOf(accountType)) * 100 + (Object.keys(ACCOUNT_CHART) as LedgerAccountType[]).indexOf(accountType);

/** A balance in its account's natural sign turned into the raw debit-less-credit figure a trial balance prints. */
export const netDebitOf = (accountType: LedgerAccountType, balance: Prisma.Decimal): Prisma.Decimal => (isCreditNormal(accountType) ? balance.neg() : balance);

/** The Debit and Credit columns for a raw net: a positive net is a debit balance, a negative one a credit balance. */
export function debitCreditOf(netDebit: Prisma.Decimal): { debit: Prisma.Decimal; credit: Prisma.Decimal } {
  const zero = new Prisma.Decimal(0);
  return netDebit.gte(0) ? { debit: netDebit, credit: zero } : { debit: zero, credit: netDebit.neg() };
}

const TRANSACTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  ledger_correction: "Manual ledger correction",
  bank_fee: "Bank fee",
};

/** A transaction type in words ("profit_accrual" -> "Profit accrual"); a manual correction says so plainly. */
export function transactionTypeLabel(type: string): string {
  const known = TRANSACTION_TYPE_LABELS[type];
  if (known) return known;
  const words = type.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
