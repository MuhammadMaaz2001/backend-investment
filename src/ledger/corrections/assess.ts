import { Prisma } from "../../generated/prisma/client";
import { PLATFORM_CURRENCY } from "../../config/constants";
import { AppError, NotFoundError } from "../../errors/AppError";
import { aumDifferenceAfter, type AumDb } from "../../dashboard/aum";
import { signedDelta } from "../accounts";
import { accountKindWords, isCorrectableAccount, sameAccount, type CorrectionAccount } from "./accounts";
import { BRAND } from "../../config/brand";

/**
 * The checks a manual ledger correction passes before it is raised, and again inside the transaction that posts it, and what the approver is shown:
 *
 *   - both accounts are ones a correction may touch, and they are two different accounts;
 *   - the amount is a positive figure in whole cents;
 *   - neither account is overdrawn: a leg that reduces an account may not take it below zero (a leg that raises an account is never refused for
 *     it, so the company's share can still be corrected upward while it is negative);
 *   - the correction leaves the assets-under-management reconciliation difference exactly where it is (the identity of dashboard/aum.ts, read by
 *     the same functions the dashboard reads it with).
 *
 * `stage` only decides the status of a refusal that is about the books having moved: 422 when it is raised or previewed, 409 when it is approved
 * (the request was fine when it was raised and is stale now).
 */

type Stage = "raise" | "approve";
type Side = "debit" | "credit";

export interface CorrectionInput {
  debit: CorrectionAccount;
  credit: CorrectionAccount;
  amount: Prisma.Decimal;
}

export interface LegView {
  side: Side;
  ownerType: CorrectionAccount["ownerType"];
  ownerId: string;
  accountType: CorrectionAccount["accountType"];
  ownerName: string;
  accountName: string;
  /** What the leg does, in a sentence for the approver ("Reduce the company's share by 500.00"). */
  words: string;
  balanceNow: Prisma.Decimal;
  balanceAfter: Prisma.Decimal;
}

export interface Assessment {
  amount: Prisma.Decimal;
  debit: LegView;
  credit: LegView;
  aum: { differenceNow: Prisma.Decimal; differenceAfter: Prisma.Decimal };
}

const ZERO = new Prisma.Decimal(0);
const MAX_AMOUNT = new Prisma.Decimal("9999999999999.99");

const refuse = (code: string, message: string, status = 422) => new AppError(status, code, message);

const OWNER_WORDS: Record<CorrectionAccount["ownerType"], string> = { platform: BRAND.company, investor: "an investor", agent: "an agent", package: "a package", category: "a category" };

/** Only the platform's share and a category's allocation can be named; says which account was asked for, in words. */
function assertAllowed(account: CorrectionAccount, side: Side) {
  if (isCorrectableAccount(account)) return;
  throw refuse(
    "LEDGER_CORRECTION_ACCOUNT_NOT_ALLOWED",
    `The ${side} cannot be the ${accountKindWords(account.accountType)} account of ${OWNER_WORDS[account.ownerType]}. A correction can only move amounts between ${BRAND.company}'s share and a category's capital allocation.`,
  );
}

export function assertAmount(amount: Prisma.Decimal) {
  if (!amount.isFinite() || amount.lte(ZERO) || amount.decimalPlaces() > 2 || amount.gt(MAX_AMOUNT)) {
    throw refuse("LEDGER_CORRECTION_AMOUNT_INVALID", "The amount must be more than zero, in dollars and cents, and not larger than the ledger can hold.");
  }
}

/** The static checks that need no read: the accounts and the amount. */
export function assertCorrectionShape(input: CorrectionInput) {
  assertAllowed(input.debit, "debit");
  assertAllowed(input.credit, "credit");
  if (sameAccount(input.debit, input.credit)) throw refuse("LEDGER_CORRECTION_SAME_ACCOUNT", "The debit and the credit are the same account. Choose two different accounts.");
  assertAmount(input.amount);
}

/** Who and what an account is, balances now and after, for one leg. Reads only; refuses nothing (the checks are `assessCorrection`'s). */
export async function viewCorrection(db: AumDb, input: CorrectionInput): Promise<{ amount: Prisma.Decimal; debit: LegView; credit: LegView }> {
  const categoryIds = [input.debit, input.credit].filter((a) => a.ownerType === "category").map((a) => a.ownerId);
  const categories = await db.category.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } });
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));

  const leg = async (side: Side, account: CorrectionAccount): Promise<LegView> => {
    if (account.ownerType === "category" && !categoryName.has(account.ownerId)) throw new NotFoundError("Category");
    const row = await db.ledgerAccount.findFirst({ where: { ownerType: account.ownerType, ownerId: account.ownerId, accountType: account.accountType, currency: PLATFORM_CURRENCY }, select: { balance: true } });
    const balanceNow = row?.balance ?? ZERO;
    const delta = signedDelta(account.accountType, side, input.amount);
    const verb = delta.gt(ZERO) ? "Increase" : "Reduce";
    const amount = input.amount.toFixed(2);
    // The two accounts a correction may touch are named in words a person reads; any other account (only reachable if the allowlist is widened) falls back to its kind.
    const [ownerName, accountName, words] =
      account.ownerType === "platform" && account.accountType === "bricketx_share"
        ? [BRAND.companyLabel, `${BRAND.companyLabel}'s share`, `${verb} ${BRAND.company}'s share by ${amount}`]
        : account.ownerType === "category"
          ? [categoryName.get(account.ownerId)!, `${categoryName.get(account.ownerId)} capital allocation`, `${verb} the capital deployed in ${categoryName.get(account.ownerId)} by ${amount}`]
          : [OWNER_WORDS[account.ownerType], `${accountKindWords(account.accountType)} account`, `${verb} the ${accountKindWords(account.accountType)} account by ${amount}`];
    return { side, ownerType: account.ownerType, ownerId: account.ownerId, accountType: account.accountType, ownerName, accountName, words, balanceNow, balanceAfter: balanceNow.plus(delta) };
  };

  return { amount: input.amount, debit: await leg("debit", input.debit), credit: await leg("credit", input.credit) };
}

export async function assessCorrection(db: AumDb, input: CorrectionInput, stage: Stage): Promise<Assessment> {
  assertCorrectionShape(input);
  const view = await viewCorrection(db, input);
  const overStatus = stage === "raise" ? 422 : 409;

  for (const leg of [view.debit, view.credit]) {
    if (leg.balanceAfter.lt(leg.balanceNow) && leg.balanceAfter.lt(ZERO)) {
      throw refuse(
        "LEDGER_CORRECTION_OVERDRAWS",
        `${leg.accountName} holds ${leg.balanceNow.toFixed(2)}, so it cannot be reduced by ${input.amount.toFixed(2)}: it would go below zero.`,
        overStatus,
      );
    }
  }

  const { before, after } = await aumDifferenceAfter(
    [
      { ownerType: input.debit.ownerType, accountType: input.debit.accountType, direction: "debit", amount: input.amount },
      { ownerType: input.credit.ownerType, accountType: input.credit.accountType, direction: "credit", amount: input.amount },
    ],
    db,
  );
  if (!before.equals(after)) {
    throw refuse(
      "LEDGER_CORRECTION_CHANGES_AUM",
      `This correction would change the assets under management reconciliation difference from ${before.toFixed(2)} to ${after.toFixed(2)}, so it cannot be made here.`,
      overStatus,
    );
  }
  return { ...view, aum: { differenceNow: before, differenceAfter: after } };
}
