import type { AccountAddressInput, AccountHolderInput, BankDetailsInput } from "./schema";

/** The three parts of a bank-account change, wherever they travel (the dedicated endpoint, the agreement
 * profile, signing's party details). Each present part replaces the stored one whole. */
export interface BankChangeInput {
  accountHolder?: AccountHolderInput;
  accountAddress?: AccountAddressInput;
  bankDetails?: BankDetailsInput;
}

export const hasBankChange = (i: BankChangeInput): boolean => i.accountHolder !== undefined || i.accountAddress !== undefined || i.bankDetails !== undefined;
