import type { Prisma } from "../generated/prisma/client";
import { PLATFORM_LEDGER_OWNER_ID } from "../config/constants";
import type { PostingInput } from "./service";

/**
 * A bank or payment fee that the company bears is its own ledger transaction of this type, never a
 * leg inside the transaction it relates to. The transaction it relates to keeps its own amount
 * (an investor's principal, a refund's full amount); the fee is posted beside it, with the same
 * `sourceType` / `sourceId` so "which refund / which investment was this fee for" is answerable
 * from the data. Use this for every fee the company pays: the caller builds the postings with
 * `bankFeePostings` and posts them through `ledger.service` like any other transaction.
 */
export const BANK_FEE_TRANSACTION_TYPE = "bank_fee";

/**
 * The postings for one bank fee: debit the running expense total, credit the generic plug
 * (`manual_adjustment`, the same neutral counterpart the short-deposit and refund postings have
 * always used). Where the expense accumulates is unchanged by the fee being its own transaction.
 */
export function bankFeePostings(amount: Prisma.Decimal): PostingInput[] {
  return [
    { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense", direction: "debit", amount },
    { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment", direction: "credit", amount },
  ];
}
