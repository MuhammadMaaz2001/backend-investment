import { prisma } from "../../src/lib/prisma";
import { hashPassword } from "../../src/lib/password";
import { assignRoles, SUPER_ADMIN_ROLE_KEY } from "../../src/users/roles";
import { checkWithAirwallex, type AirwallexCheck } from "../../src/investors/bank/airwallexCheck";
import { evaluateBankAccount } from "../../src/investors/bank/evaluate";
import { shapeFromAccount } from "../../src/investors/bank/account";
import type { BankAccountShape } from "../../src/investors/bank/types";
import type { SeedSecrets } from "./devSeedGuard";

/**
 * Creates the local test accounts browser checks and sandbox runs need, so nobody has to sign up,
 * pass KYC or enrol an authenticator by hand. Each account is created ONLY if no user with that email
 * exists; an existing account is never read back into, updated or "repaired" — its password, MFA
 * secret and roles are left exactly as they are. Safe to re-run.
 *
 * The one thing it may do for an account that already exists is finish the seeded investor's BANK
 * account — and only when that account is provably the seed's own and no person has touched it (see
 * seedOwnsAccount). It never reads or writes a password, an MFA secret or a role of an existing user.
 *
 * The caller (scripts/dev-seed-test-accounts.ts) has already refused to run anywhere but the local dev
 * database. Passwords and the MFA secret come from the environment and are never printed here.
 */

export const SEED_EMAIL_DOMAIN = "example.local";

export const SEED_INVESTOR = {
  email: `seed-investor@${SEED_EMAIL_DOMAIN}`,
  fullName: "Oliver Testwell",
  phone: "+447700900123",
  country: "GB",
  nationality: "GB",
  address: "12 Example Street, London, EC1A 1BB, United Kingdom",
  identityDocumentType: "passport" as const,
  identityDocumentNumber: "SEED1234567",
  // A UK account in the shapes the real validators accept (NWBKGB2L is a real-format BIC; the IBAN is
  // the standard published example). Test data only.
  // The account holder's first/last name and structured address (the bank-details rules ask for both).
  firstName: "Oliver",
  lastName: "Testwell",
  structuredAddress: { street: "12 Example Street", city: "London", postcode: "EC1A 1BB", country: "GB" },
  bank: {
    bankName: "NatWest",
    country: "GB",
    accountNumber: "31926819",
    iban: "GB29NWBK60161331926819",
    swiftBic: "NWBKGB2L",
  },
};

export const SEED_ADMINS = [
  { email: `seed-admin@${SEED_EMAIL_DOMAIN}`, role: "admin" },
  { email: `seed-finance-admin@${SEED_EMAIL_DOMAIN}`, role: "finance_admin" },
  { email: `seed-compliance-admin@${SEED_EMAIL_DOMAIN}`, role: "compliance_admin" },
  { email: `seed-super-admin@${SEED_EMAIL_DOMAIN}`, role: SUPER_ADMIN_ROLE_KEY },
] as const;

export interface SeedOutcome {
  email: string;
  kind: "investor" | "admin";
  roles: string[];
  outcome: "created" | "already_exists" | "skipped" | "completed";
  note?: string;
}

/** Asks Airwallex whether it would accept an account. Injected so a run can be held to the sandbox. */
export type ValidateAccount = (shape: BankAccountShape) => Promise<AirwallexCheck>;

/** The seed investor's payout account in the one shape every payout account has: names, structured address, bank. */
function seedAccountShape(): BankAccountShape {
  const i = SEED_INVESTOR;
  return {
    kind: "individual",
    legalName: i.fullName,
    firstName: i.firstName,
    lastName: i.lastName,
    address: { street: i.structuredAddress.street, city: i.structuredAddress.city, state: null, postcode: i.structuredAddress.postcode, country: i.structuredAddress.country },
    bankDetails: { ...i.bank, localClearingCode: null, additionalDetails: null },
  };
}

/** What a validation answer means for the stored account. Unreachable is not a refusal: saved as not yet validated. */
function validationFields(check: AirwallexCheck, now: Date) {
  if (check.outcome === "validated") return { validationStatus: "validated" as const, validatedAt: now, validationMessage: null };
  if (check.outcome === "refused") return { validationStatus: "refused" as const, validatedAt: null, validationMessage: check.message };
  return { validationStatus: "not_validated" as const, validatedAt: null, validationMessage: null };
}

/** The columns of the seed's account, written whole (so a stale or missing value is replaced, never merged). */
function seedAccountColumns() {
  const shape = seedAccountShape();
  return {
    legalName: shape.legalName!,
    firstName: shape.firstName,
    lastName: shape.lastName,
    addressStreet: shape.address.street,
    addressCity: shape.address.city,
    addressState: null,
    addressPostcode: shape.address.postcode,
    addressCountry: shape.address.country,
    bankDetails: SEED_INVESTOR.bank,
  };
}

/** The local rules (never the network) applied to the seed's own account: it must pass before Airwallex is asked. */
async function assertSeedAccountComplete(): Promise<void> {
  const shape = seedAccountShape();
  const issues = evaluateBankAccount(shape);
  if (issues.length > 0) throw new Error(`[dev-seed] The seed's own bank account no longer passes the bank-details rules: ${issues.map((i) => i.message).join(" ")}`);
}

/**
 * True only when the account is provably the one this seed created and nobody has changed since. Every
 * condition must hold: the profile carries the seed's name and its recognisable identity-document number,
 * the investor has exactly this one account, held in the seed investor's name, no change to it was ever
 * confirmed or is waiting (a person changing it leaves a history row or a pending row), and every value
 * stored is empty or exactly the seed's. A single doubt and the account is left alone.
 */
async function seedOwnsAccount(userId: string): Promise<{ id: string } | null> {
  const i = SEED_INVESTOR;
  const investor = await prisma.investorProfile.findUnique({ where: { userId }, include: { investingAccounts: true } });
  if (!investor || investor.fullName !== i.fullName || investor.identityDocumentNumber !== i.identityDocumentNumber) return null;
  if (investor.investingAccounts.length !== 1) return null;
  const account = investor.investingAccounts[0];
  if (account.legalName !== i.fullName || account.type !== "individual") return null;
  if ((await prisma.investingAccountChange.count({ where: { investorId: investor.id } })) > 0) return null;
  if ((await prisma.investingAccountPendingChange.count({ where: { investorId: investor.id } })) > 0) return null;

  const seed = seedAccountColumns();
  const emptyOrSeed = (stored: string | null | undefined, wanted: string | null) => stored == null || stored === "" || stored === wanted;
  const stored = shapeFromAccount(account).bankDetails;
  const want = SEED_INVESTOR.bank;
  const valuesAreTheSeeds =
    emptyOrSeed(account.firstName, seed.firstName) &&
    emptyOrSeed(account.lastName, seed.lastName) &&
    emptyOrSeed(account.addressStreet, seed.addressStreet) &&
    emptyOrSeed(account.addressCity, seed.addressCity) &&
    emptyOrSeed(account.addressPostcode, seed.addressPostcode) &&
    emptyOrSeed(account.addressCountry, seed.addressCountry) &&
    account.addressState === null &&
    emptyOrSeed(stored.bankName, want.bankName) &&
    emptyOrSeed(stored.country, want.country) &&
    emptyOrSeed(stored.accountNumber, want.accountNumber) &&
    emptyOrSeed(stored.iban, want.iban) &&
    emptyOrSeed(stored.swiftBic, want.swiftBic) &&
    stored.localClearingCode == null &&
    stored.additionalDetails == null;
  return valuesAreTheSeeds ? { id: account.id } : null;
}

/** Finishes the seed's own account: complete in the current shape and validated. Writes nothing it does not have to. */
async function completeSeedAccount(accountId: string, validate: ValidateAccount): Promise<"completed" | "unchanged"> {
  const account = await prisma.investingAccount.findUniqueOrThrow({ where: { id: accountId } });
  const complete = evaluateBankAccount(shapeFromAccount(account)).length === 0;
  if (complete && account.validationStatus === "validated") return "unchanged";

  const now = new Date();
  const check = await validate(seedAccountShape());
  await prisma.investingAccount.update({
    where: { id: accountId },
    data: { ...(complete ? {} : { ...seedAccountColumns(), detailsChangedAt: now }), ...validationFields(check, now) },
  });
  return "completed";
}

async function seedInvestor(secrets: SeedSecrets, validate: ValidateAccount): Promise<SeedOutcome> {
  const i = SEED_INVESTOR;
  const base = { email: i.email, kind: "investor" as const, roles: ["investor"] };
  const existing = await prisma.user.findUnique({ where: { email: i.email }, select: { id: true } });
  if (existing) {
    // The existing user's password, MFA secret and roles are never read here; at most its own seeded bank account is finished.
    const owned = await seedOwnsAccount(existing.id);
    if (!owned) return { ...base, outcome: "already_exists", note: "left untouched" };
    const result = await completeSeedAccount(owned.id, validate);
    return result === "completed"
      ? { ...base, outcome: "completed", note: "finished the seeded bank account; nothing else was touched" }
      : { ...base, outcome: "already_exists", note: "left untouched" };
  }

  await assertSeedAccountComplete();
  const passwordHash = await hashPassword(secrets.password);
  const now = new Date();
  // Airwallex is asked outside the transaction. Unreachable is not a failure: the account is saved not yet validated.
  const check = await validate(seedAccountShape());

  await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: { email: i.email, password: passwordHash, status: "active", emailVerified: true, createdAt: now, updatedAt: now },
    });
    const investor = await tx.investorProfile.create({
      data: {
        userId: user.id,
        fullName: i.fullName,
        phone: i.phone,
        country: i.country,
        nationality: i.nationality,
        address: i.address,
        identityDocumentType: i.identityDocumentType,
        identityDocumentNumber: i.identityDocumentNumber,
        kycStatus: "approved",
        createdAt: now,
        updatedAt: now,
      },
    });
    await tx.userRole.create({ data: { userId: user.id, roleKey: "investor" } });

    const kyc = await tx.kycProfile.create({
      data: {
        investorId: investor.id,
        kycType: "individual",
        status: "approved",
        currentStep: "review",
        fullLegalName: i.fullName,
        dateOfBirth: new Date("1985-06-15"),
        nationality: i.nationality,
        countryOfResidence: i.country,
        countryOfCitizenship: i.nationality,
        expectedInvestmentAmount: "50000",
        declarationAccepted: true,
        declarationAcceptedAt: now,
        submittedAt: now,
        approvedAt: now,
        updatedAt: now,
      },
    });
    await tx.kycIndividualDetails.create({ data: { kycProfileId: kyc.id, residentialAddress: i.address } });

    // The account holder is the investor's own name, so a refund or payout to it passes the checks. Complete,
    // with its change time set as if the investor had confirmed it, and validated by Airwallex's own answer
    // (or saved not yet validated when it could not be asked): the sandbox refund checks need a ready account.
    await tx.investingAccount.create({
      data: { investorId: investor.id, type: "individual", ...seedAccountColumns(), detailsChangedAt: now, ...validationFields(check, now) },
    });
  });
  return { ...base, outcome: "created", note: check.outcome === "validated" ? undefined : check.outcome === "refused" ? "bank account REFUSED by Airwallex" : "bank account not validated (Airwallex could not be asked)" };
}

async function seedAdmin(entry: (typeof SEED_ADMINS)[number], secrets: SeedSecrets): Promise<SeedOutcome> {
  const base = { email: entry.email, kind: "admin" as const, roles: [entry.role] };
  if (await prisma.user.findUnique({ where: { email: entry.email }, select: { id: true } })) {
    return { ...base, outcome: "already_exists", note: "left untouched" };
  }
  // There is exactly one super admin; never try to make a second.
  if (entry.role === SUPER_ADMIN_ROLE_KEY && (await prisma.userRole.findFirst({ where: { roleKey: SUPER_ADMIN_ROLE_KEY }, select: { userId: true } }))) {
    return { ...base, outcome: "skipped", note: "a super admin already exists, and there can be only one" };
  }
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email: entry.email,
      password: await hashPassword(secrets.password),
      status: "active",
      emailVerified: true,
      // Enrolled up front from the shared secret, so a browser check can sign in with a generated code.
      twoFactorEnabled: true,
      twoFactorSecret: secrets.totpSecret,
      createdAt: now,
      updatedAt: now,
    },
  });
  await assignRoles(user.id, [entry.role]);
  return { ...base, outcome: "created" };
}

export async function seedTestAccounts(secrets: SeedSecrets, validate: ValidateAccount = checkWithAirwallex): Promise<SeedOutcome[]> {
  const results: SeedOutcome[] = [await seedInvestor(secrets, validate)];
  for (const entry of SEED_ADMINS) results.push(await seedAdmin(entry, secrets));
  return results;
}
