import { createHash } from "node:crypto";
import type { InvestingAccount, Investment, Prisma } from "../generated/prisma/client";
import type { BankAccountRow, BankReadiness } from "../investors/bank/account";
import { shapeFromAccount, maskReference } from "../investors/bank/account";
import { blindIndex } from "../security/crypto";

/**
 * The one check of whether an investor's payout account can be sent money, shared by refunds and payouts so the
 * two can never disagree: the account must be complete for its country AND accepted by Airwallex (see
 * investors/bank/account.ts's evaluateAccountReadiness, which produces the readiness this reads). Each caller
 * words the refusal for its own audience; the decision is made here.
 */
export type AccountBlock =
  | { kind: "incomplete"; missing: string[] }
  | { kind: "refused"; validationMessage: string | null }
  | { kind: "not_validated" };

/** Why the account cannot be sent money to yet; null when it can. */
/**
 * `requireValidated` is false for a payment that is paid by hand, and in a deployment with no Airwallex (payments/channel.ts's accountValidationRequired):
 * such a payment needs a COMPLETE account and nothing more. A refusal Airwallex has recorded still blocks it, because the account really is wrong.
 */
export function accountBlock(account: InvestingAccount | null, readiness: BankReadiness, opts: { requireValidated?: boolean } = {}): AccountBlock | null {
  const requireValidated = opts.requireValidated ?? true;
  if (!account || !readiness.complete) return { kind: "incomplete", missing: readiness.issues.map((i) => i.label) };
  if (readiness.validationStatus === "refused") return { kind: "refused", validationMessage: readiness.validationMessage };
  if (requireValidated && readiness.validationStatus !== "validated") return { kind: "not_validated" };
  return null;
}

/** The investing account an investment's payouts and refunds go to: the one it is linked to, and only if it
 * belongs to the investment's own investor. Null when the investment is linked to none. */
export async function accountForInvestment(db: Prisma.TransactionClient, investment: Pick<Investment, "investorId" | "investingAccountId">): Promise<InvestingAccount | null> {
  if (!investment.investingAccountId) return null;
  return db.investingAccount.findFirst({ where: { id: investment.investingAccountId, investorId: investment.investorId } });
}

/**
 * What a person approving a payout is shown of where it goes, and what is compared again just before sending: the
 * account, when its details last changed, and a hash of everything a transfer to it would use (holder, bank,
 * SWIFT, account reference, address). Never a whole account number: the hash is keyed (an HMAC under BLIND_INDEX_KEY, so a
 * leaked hash cannot be brute-forced back to an account number) and the reference is the last four characters. A hash stored
 * before it was keyed is a bare SHA-256; `destinationMatches` still recognises it so a payout approved earlier is not
 * falsely held.
 */
export interface DestinationFingerprint {
  accountId: string;
  detailsChangedAt: string | null;
  hash: string;
  holder: string;
  bankName: string | null;
  bankCountry: string | null;
  accountReference: string | null;
}

/** An investor's account or an agent's: anything with an id and the stored payout details. */
export type DestinableAccount = BankAccountRow & { id: string };

function destinationMaterial(account: DestinableAccount): string {
  const shape = shapeFromAccount(account);
  const b = shape.bankDetails;
  return JSON.stringify([
    account.id,
    shape.kind,
    shape.legalName,
    shape.firstName,
    shape.lastName,
    shape.address,
    b.bankName,
    b.country,
    b.iban,
    b.accountNumber,
    b.swiftBic,
    b.localClearingCode,
    b.additionalDetails,
  ]);
}

export function destinationFingerprint(account: DestinableAccount, purpose = "payout-destination"): DestinationFingerprint {
  const b = shapeFromAccount(account).bankDetails;
  return {
    accountId: account.id,
    detailsChangedAt: account.detailsChangedAt ? account.detailsChangedAt.toISOString() : null,
    hash: blindIndex(purpose, destinationMaterial(account)),
    holder: account.legalName,
    bankName: b.bankName ?? null,
    bankCountry: b.country ?? null,
    accountReference: maskReference(b.iban ?? b.accountNumber ?? null),
  };
}

/** Whether a stored hash (keyed, or an older bare SHA-256) is the one this account gives now. */
export function destinationMatches(storedHash: string | null | undefined, account: DestinableAccount, purpose = "payout-destination"): boolean {
  if (!storedHash) return false;
  const material = destinationMaterial(account);
  return storedHash.startsWith("bi1.") ? storedHash === blindIndex(purpose, material) : storedHash === createHash("sha256").update(material).digest("hex");
}
