import type { LedgerAccountType, LedgerOwnerType } from "../../generated/prisma/client";
import { PLATFORM_LEDGER_OWNER_ID } from "../../config/constants";

/**
 * The only accounts a manual ledger correction may touch (phase 1): the company's own share and a category's capital allocation. Nothing owned by an
 * investor, an agent or a package, and no other platform account, can be corrected here - those move through the flows that own them (a refund, a
 * payout, a settlement). The database holds the same rule in a CHECK on `ledger_corrections`, so a row naming any other account cannot exist.
 */

export interface CorrectionAccount {
  ownerType: LedgerOwnerType;
  ownerId: string;
  accountType: LedgerAccountType;
}

export function isCorrectableAccount(account: CorrectionAccount): boolean {
  if (account.ownerType === "platform") return account.ownerId === PLATFORM_LEDGER_OWNER_ID && account.accountType === "bricketx_share";
  if (account.ownerType === "category") return account.accountType === "category_allocation";
  return false;
}

export const sameAccount = (a: CorrectionAccount, b: CorrectionAccount) => a.ownerType === b.ownerType && a.ownerId === b.ownerId && a.accountType === b.accountType;

/** An account kind in words a person reads ("profit payable"), for a refusal. */
export const accountKindWords = (accountType: LedgerAccountType) => accountType.replace(/_/g, " ");
