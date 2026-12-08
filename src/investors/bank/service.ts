import { prisma } from "../../lib/prisma";
import { NotFoundError } from "../../errors/AppError";
import { accountKindOf, bankAccountView, evaluateAccountReadiness, pendingChangeView, readinessView } from "./account";
import { findLivePendingChange } from "./changes";
import { bankRequirementsFor } from "./requirements";

async function latestAccount(investorId: string) {
  return prisma.investingAccount.findFirst({ where: { investorId }, orderBy: { createdAt: "desc" } });
}

/** The investor's own payout account, masked, with whether it is ready for a payout and any change waiting for its code. */
export async function getOwnBankAccount(investorId: string) {
  const account = await latestAccount(investorId);
  const pending = await findLivePendingChange(investorId);
  return {
    bankAccount: account ? bankAccountView(account) : null,
    readiness: readinessView(evaluateAccountReadiness(account)),
    pendingChange: pending ? pendingChangeView(pending) : null,
  };
}

/** What the form asks for — for this investor (an individual or a company). The same list for every country, so no outside service is asked. */
export async function getOwnBankRequirements(investorId: string, country: string) {
  const kyc = await prisma.kycProfile.findUnique({ where: { investorId }, select: { kycType: true } });
  return { requirements: bankRequirementsFor(country, accountKindOf(kyc?.kycType)) };
}

/** The investor's current payout account as an admin reads it: masked, with whether it is ready for a payout and whether a change waits for its code. */
export async function getInvestorBankSummary(investorId: string) {
  const account = await latestAccount(investorId);
  const pending = await findLivePendingChange(investorId);
  return {
    account,
    bankAccount: account ? bankAccountView(account, "admin") : null,
    readiness: readinessView(evaluateAccountReadiness(account), "admin"),
    pendingChange: pending ? { expiresAt: pending.expiresAt.toISOString() } : null,
  };
}

/** An admin's read-only view: masked details, validation state, last change and the masked history. Never editable by an admin. */
export async function getInvestorBankAccountForAdmin(investorId: string) {
  const investor = await prisma.investorProfile.findUnique({ where: { id: investorId }, include: { user: { select: { email: true } } } });
  if (!investor) throw new NotFoundError("Investor");
  const { account, bankAccount, readiness, pendingChange } = await getInvestorBankSummary(investorId);
  const history = account
    ? await prisma.investingAccountChange.findMany({ where: { investingAccountId: account.id }, orderBy: { createdAt: "desc" }, take: 50 })
    : [];
  return {
    investor: { id: investor.id, name: investor.fullName, email: investor.user.email, rfid: investor.investorRfid },
    bankAccount,
    readiness,
    pendingChange,
    history: history.map((h) => ({
      id: h.id,
      kind: h.kind,
      changedFields: h.changedFields,
      before: (h.oldMasked as Record<string, unknown> | null) ?? null,
      after: h.newMasked as Record<string, unknown>,
      createdAt: h.createdAt.toISOString(),
    })),
  };
}
