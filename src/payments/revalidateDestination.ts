import { prisma } from "../lib/prisma";
import { AppError, ConflictError } from "../errors/AppError";
import { evaluateAccountReadiness, shapeFromAccount } from "../investors/bank/account";
import { checkWithAirwallex } from "../investors/bank/airwallexCheck";
import { accountForInvestment } from "./destinationCheck";

/**
 * Money the bank sent back goes out again only to bank details that pass a fresh check with the bank network now: the stored
 * "validated" is from before the money bounced. Run outside any transaction (it calls out). Records the answer on the account only if its
 * details have not changed meanwhile. Shared by a payout's and a withdrawal's release; `noun` is the word for what is being released, so
 * each says "this payout" or "this withdrawal". Returns the account that was checked.
 */
export async function revalidateInvestmentDestination(investmentId: string, noun: "payout" | "withdrawal"): Promise<{ accountId: string; checkedAt: string }> {
  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId }, select: { investorId: true, investingAccountId: true } });
  const account = await accountForInvestment(prisma, investment);
  if (!account) throw new ConflictError(`The investor has no payout bank account linked to this investment, so this ${noun} can't be released yet.`);
  const readiness = evaluateAccountReadiness(account);
  if (!readiness.complete) throw new ConflictError(`The investor's payout bank details are missing something a transfer needs, so this ${noun} can't be released yet.`);
  const check = await checkWithAirwallex(shapeFromAccount(account));
  if (check.outcome === "unavailable") {
    throw new AppError(503, "BANK_CHECK_UNAVAILABLE", "The bank network could not be reached to check the investor's bank details. Try again in a few minutes.");
  }
  // No Airwallex in this deployment (fully manual): nothing to check beyond the completeness above.
  if (check.outcome === "not_connected") return { accountId: account.id, checkedAt: new Date().toISOString() };
  const now = new Date();
  const guard = { id: account.id, detailsChangedAt: account.detailsChangedAt };
  if (check.outcome === "refused") {
    await prisma.investingAccount.updateMany({ where: guard, data: { validationStatus: "refused", validatedAt: null, validationMessage: check.message } });
    throw new ConflictError(`The bank network no longer accepts the investor's bank details, so this ${noun} can't be released. The investor has to correct them first.`);
  }
  await prisma.investingAccount.updateMany({ where: guard, data: { validationStatus: "validated", validatedAt: now, validationMessage: null } });
  return { accountId: account.id, checkedAt: now.toISOString() };
}
