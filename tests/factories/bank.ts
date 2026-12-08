import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { settleBankValidations } from "../../src/investors/bank/changes";
import { sentEmails } from "../helpers/mailer";

// Payout bank accounts for tests. The shapes are ones the real rules accept: the IBANs are the
// standards' published examples (their check digits are valid), so nothing here is a real account.

export const GB_BANK_DETAILS = {
  bankName: "National Westminster Bank",
  country: "GB",
  iban: "GB29NWBK60161331926819",
  swiftBic: "NWBKGB2L",
};
export const GB_ADDRESS = { street: "1 Test Street", city: "London", postcode: "E1 1AA", country: "GB" };

export const AE_BANK_DETAILS = { bankName: "Emirates NBD", country: "AE", iban: "AE070331234567890123456", swiftBic: "EBILAEAD" };
export const AE_ADDRESS = { street: "1 Sheikh Zayed Road", city: "Dubai", country: "AE" };
export const PK_BANK_DETAILS = { bankName: "Standard Chartered", country: "PK", iban: "PK36SCBL0000001123456702", swiftBic: "SCBLPKKX" };
export const PK_ADDRESS = { street: "12 Main Boulevard", city: "Lahore", postcode: "54000", country: "PK" };
export const KE_BANK_DETAILS = { bankName: "KCB Bank", country: "KE", accountNumber: "1234567890", swiftBic: "KCBLKENX" };
export const KE_ADDRESS = { street: "1 Kenyatta Avenue", city: "Nairobi", postcode: "00100", country: "KE" };
// A country outside the four launch countries.
export const DE_BANK_DETAILS = { bankName: "Deutsche Bank", country: "DE", iban: "DE89370400440532013000", swiftBic: "DEUTDEFF" };
export const DE_ADDRESS = { street: "Unter den Linden 1", city: "Berlin", postcode: "10117", country: "DE" };

export function splitName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/);
  return { firstName: parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0], lastName: parts[parts.length - 1] };
}

/** The request body for a complete GB account held by `fullName`. */
export function gbChangeBody(fullName = "Amara Okafor", overrides: Record<string, unknown> = {}) {
  return { accountHolder: splitName(fullName), accountAddress: GB_ADDRESS, bankDetails: GB_BANK_DETAILS, ...overrides };
}

/** Prisma data for an investing account that is complete and validated — as if the investor had confirmed it. */
export function validatedAccountData(investorId: string, fullName: string, overrides: Record<string, unknown> = {}) {
  const { firstName, lastName } = splitName(fullName);
  const now = new Date();
  return {
    investorId,
    type: "individual" as const,
    legalName: fullName,
    firstName,
    lastName,
    addressStreet: GB_ADDRESS.street,
    addressCity: GB_ADDRESS.city,
    addressPostcode: GB_ADDRESS.postcode,
    addressCountry: GB_ADDRESS.country,
    bankDetails: GB_BANK_DETAILS as object,
    detailsChangedAt: now,
    validationStatus: "validated" as const,
    validatedAt: now,
    ...overrides,
  };
}

export async function createValidatedAccount(investorId: string, fullName: string, overrides: Record<string, unknown> = {}) {
  return prisma.investingAccount.create({ data: validatedAccountData(investorId, fullName, overrides) });
}

/** The 6-digit code in the most recent confirmation email (sent through the mocked mailer). */
export function lastConfirmationCode(to?: string): string {
  const mails = sentEmails.filter((m) => m.subject === "Your Investment Portal bank details confirmation code" && (to === undefined || m.to === to));
  const last = mails[mails.length - 1];
  if (!last) throw new Error("no confirmation email was sent");
  const match = last.body.match(/\b(\d{6})\b/);
  if (!match) throw new Error("the confirmation email carried no code");
  return match[1];
}

/**
 * Sets the account the way an investor does: first details apply at once (no code), a change to existing
 * details is confirmed with the emailed code. Either way the result is `{ bankAccount, readiness }`. The bank network's check
 * runs in the background after a save; this waits for it, so the account's stored validation status is settled on return.
 */
export async function setBankAccountViaApi(headers: Record<string, string>, email: string, body: Record<string, unknown>) {
  const submit = await request(app).post("/investors/me/bank-account/changes").set(headers).send(body);
  if (submit.status === 200 && submit.body.outcome.status === "applied") {
    await settleBankValidations();
    return { status: 200, body: { bankAccount: submit.body.outcome.bankAccount, readiness: submit.body.outcome.readiness } };
  }
  if (submit.status !== 202) throw new Error(`submit failed: ${submit.status} ${JSON.stringify(submit.body)}`);
  const confirm = await request(app)
    .post(`/investors/me/bank-account/changes/${submit.body.outcome.change.id}/confirm`)
    .set(headers)
    .send({ code: lastConfirmationCode(email) });
  if (confirm.status !== 200) throw new Error(`confirm failed: ${confirm.status} ${JSON.stringify(confirm.body)}`);
  await settleBankValidations();
  return { status: confirm.status, body: confirm.body as { bankAccount: Record<string, any>; readiness: Record<string, any> } };
}

/** A complete, validated account for the investor behind `userId`, held in their own name — for tests that
 * need a signable investor and are not about the bank-details flow itself. */
export async function ensureValidatedAccount(userId: string, overrides: Record<string, unknown> = {}) {
  const investor = await prisma.investorProfile.findUniqueOrThrow({ where: { userId } });
  const existing = await prisma.investingAccount.findFirst({ where: { investorId: investor.id } });
  if (existing) return existing;
  return createValidatedAccount(investor.id, investor.fullName, overrides);
}

/** Overrides that make the validated account a complete UAE one (what several e-sign tests print). */
export const AE_ACCOUNT = { bankDetails: AE_BANK_DETAILS, addressStreet: AE_ADDRESS.street, addressCity: AE_ADDRESS.city, addressPostcode: null, addressCountry: "AE" };
/** And one whose bank is called "Test Bank" (a UK account, so it passes the real rules). */
export const TEST_BANK_ACCOUNT = { bankDetails: { ...GB_BANK_DETAILS, bankName: "Test Bank" } };
