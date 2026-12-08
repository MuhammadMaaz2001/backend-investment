import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { prisma } from "../../src/lib/prisma";
import { verifyPassword } from "../../src/lib/password";
import { evaluateAgreementRequirements } from "../../src/investors/agreementRequirements";
import { evaluateAccountReadiness } from "../../src/investors/bank/account";
import { ibanSchema, swiftBicSchema } from "../../src/lib/bankFields";
import { assertDevSeedAllowed, readSeedSecrets } from "../../scripts/lib/devSeedGuard";
import { SEED_ADMINS, SEED_INVESTOR, seedTestAccounts } from "../../scripts/lib/seedTestAccounts";
import { ibanChecksumValid } from "../helpers/iban";

import { createAdmin, createApprovedInvestor } from "../factories/users";
import { fakeAirwallex } from "../helpers/fakeAirwallex";

// scripts/dev-seed-test-accounts.ts — a dev-only seed of one approved investor with a complete UK
// bank account and one MFA-enrolled admin per role. It refuses to run anywhere but the dev database,
// creates only accounts that do not exist, and never changes an existing one.

const SECRETS = { password: "Seed-Passw0rd-for-tests", totpSecret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP" };
const DEV_URL = "postgresql://user:pass@localhost:5432/bricketx_portal_dev";

describe("the seed refuses to run outside the dev database", () => {
  it("accepts the local dev database outside production", () => {
    expect(() => assertDevSeedAllowed({ DATABASE_URL: DEV_URL, NODE_ENV: "development" })).not.toThrow();
    expect(() => assertDevSeedAllowed({ DATABASE_URL: DEV_URL })).not.toThrow();
  });

  it("refuses the test database, any other database name, a remote host, and a missing URL", () => {
    expect(() => assertDevSeedAllowed({ DATABASE_URL: process.env.DATABASE_URL, NODE_ENV: "development" })).toThrow(/Refusing to run against database/);
    expect(() => assertDevSeedAllowed({ DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_staging" })).toThrow(/Refusing to run against database/);
    expect(() => assertDevSeedAllowed({ DATABASE_URL: "postgresql://u:p@db.example.com:5432/bricketx_portal_dev" })).toThrow(/Refusing to run against host/);
    expect(() => assertDevSeedAllowed({})).toThrow(/DATABASE_URL is not set/);
  });

  it("refuses production even against the dev database name", () => {
    expect(() => assertDevSeedAllowed({ DATABASE_URL: DEV_URL, NODE_ENV: "production" })).toThrow(/NODE_ENV=production/);
    expect(() => assertDevSeedAllowed({ DATABASE_URL: DEV_URL, NODE_ENV: "Production" })).toThrow(/NODE_ENV=production/);
  });

  it("needs a real password and a base32 authenticator secret from the environment, and never echoes them", () => {
    expect(() => readSeedSecrets({})).toThrow(/DEV_SEED_PASSWORD/);
    expect(() => readSeedSecrets({ DEV_SEED_PASSWORD: "short" })).toThrow(/DEV_SEED_PASSWORD/);
    expect(() => readSeedSecrets({ DEV_SEED_PASSWORD: SECRETS.password })).toThrow(/DEV_SEED_TOTP_SECRET/);
    expect(() => readSeedSecrets({ DEV_SEED_PASSWORD: SECRETS.password, DEV_SEED_TOTP_SECRET: "not base32 !!" })).toThrow(/DEV_SEED_TOTP_SECRET/);
    try {
      readSeedSecrets({ DEV_SEED_PASSWORD: "short", DEV_SEED_TOTP_SECRET: SECRETS.totpSecret });
    } catch (err) {
      expect(String(err)).not.toContain("short");
      expect(String(err)).not.toContain(SECRETS.totpSecret);
    }
    expect(readSeedSecrets({ DEV_SEED_PASSWORD: SECRETS.password, DEV_SEED_TOTP_SECRET: "jbsw y3dp ehpk 3pxp jbsw y3dp ehpk 3pxp" })).toEqual(SECRETS);
  });

  const tsNode = path.resolve(__dirname, "../../node_modules/ts-node/dist/bin.js");
  const script = path.resolve(__dirname, "../../scripts/dev-seed-test-accounts.ts");
  function runCli(env: Record<string, string>) {
    return spawnSync(process.execPath, [tsNode, "--transpile-only", script], {
      cwd: path.resolve(__dirname, "../.."),
      env: { PATH: process.env.PATH ?? "", ...env },
      encoding: "utf8",
      timeout: 90_000,
    });
  }

  it("the command line itself exits non-zero against the test database and creates nothing", async () => {
    const run = runCli({ DATABASE_URL: process.env.DATABASE_URL!, NODE_ENV: "development", DEV_SEED_PASSWORD: SECRETS.password, DEV_SEED_TOTP_SECRET: SECRETS.totpSecret });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/Refusing to run against database/);
    expect(run.stdout + run.stderr).not.toContain(SECRETS.password);
    expect(run.stdout + run.stderr).not.toContain(SECRETS.totpSecret);
    expect(await prisma.user.count()).toBe(0);
  }, 120_000);

  it("the command line refuses production, and asks for the secrets before it touches any database", () => {
    const production = runCli({ DATABASE_URL: DEV_URL, NODE_ENV: "production", DEV_SEED_PASSWORD: SECRETS.password, DEV_SEED_TOTP_SECRET: SECRETS.totpSecret });
    expect(production.status).toBe(1);
    expect(production.stderr).toMatch(/NODE_ENV=production/);

    const noSecrets = runCli({ DATABASE_URL: DEV_URL, NODE_ENV: "development", DEV_SEED_PASSWORD: "", DEV_SEED_TOTP_SECRET: "" });
    expect(noSecrets.status).toBe(1);
    expect(noSecrets.stderr).toMatch(/DEV_SEED_PASSWORD/);
  }, 120_000);
});

describe("seeding the accounts", () => {
  it("creates an approved investor with a complete UK account, and one MFA-enrolled admin per role", async () => {
    const results = await seedTestAccounts(SECRETS);
    expect(results.map((r) => [r.email, r.outcome])).toEqual([
      [SEED_INVESTOR.email, "created"],
      ...SEED_ADMINS.map((a) => [a.email, "created"]),
    ]);

    const investor = await prisma.user.findUniqueOrThrow({
      where: { email: SEED_INVESTOR.email },
      include: { investorProfile: { include: { kycProfile: { include: { individualDetails: true } }, investingAccounts: true } }, userRoles: true },
    });
    expect(investor.status).toBe("active");
    expect(investor.emailVerified).toBe(true);
    expect(investor.twoFactorEnabled).toBe(false);
    expect(investor.userRoles.map((r) => r.roleKey)).toEqual(["investor"]);
    const profile = investor.investorProfile!;
    expect(profile.kycStatus).toBe("approved");
    expect(profile.kycProfile?.status).toBe("approved");
    expect(profile.address).toBeTruthy();
    expect(profile.kycProfile?.individualDetails?.residentialAddress).toBeTruthy();
    expect(profile.investorRfid).toBeNull(); // given at first activation, not by the seed

    // A complete account whose holder is the investor's own name, in shapes the real validators accept.
    expect(profile.investingAccounts).toHaveLength(1);
    const account = profile.investingAccounts[0];
    expect(account.legalName).toBe(profile.fullName);
    const bank = account.bankDetails as Record<string, string>;
    expect(bank.swiftBic).toBe("NWBKGB2L");
    expect(swiftBicSchema.safeParse(bank.swiftBic).success).toBe(true);
    expect(ibanSchema.safeParse(bank.iban).success).toBe(true);
    expect(bank.country).toBe("GB");
    // Complete by the shared rules, with a first/last name and a structured address, and already validated.
    expect(account).toMatchObject({ firstName: "Oliver", lastName: "Testwell", addressCity: "London", addressCountry: "GB", validationStatus: "validated" });
    expect(await evaluateAccountReadiness(account)).toMatchObject({ complete: true, ready: true, issues: [] });
    expect(
      evaluateAgreementRequirements({
        partyType: "individual",
        identityDocumentType: profile.identityDocumentType,
        identityDocumentNumber: profile.identityDocumentNumber,
        bankAccount: {
          legalName: account.legalName,
          details: account.bankDetails,
          firstName: account.firstName,
          lastName: account.lastName,
          address: { street: account.addressStreet, city: account.addressCity, state: account.addressState, postcode: account.addressPostcode, country: account.addressCountry },
        },
      }).complete,
    ).toBe(true);
    expect(await verifyPassword(investor.password, SECRETS.password)).toBe(true);

    for (const entry of SEED_ADMINS) {
      const admin = await prisma.user.findUniqueOrThrow({ where: { email: entry.email }, include: { userRoles: true } });
      expect(admin.userRoles.map((r) => r.roleKey)).toEqual([entry.role]);
      expect(admin.twoFactorEnabled).toBe(true);
      expect(admin.twoFactorSecret).toBe(SECRETS.totpSecret);
      expect(await verifyPassword(admin.password, SECRETS.password)).toBe(true);
    }
  });

  it("is idempotent: a second run creates nothing and changes nothing", async () => {
    await seedTestAccounts(SECRETS);
    const snapshot = async () => ({
      users: await prisma.user.findMany({ orderBy: { email: "asc" }, select: { id: true, email: true, password: true, twoFactorSecret: true, updatedAt: true } }),
      accounts: await prisma.investingAccount.count(),
      roles: await prisma.userRole.count(),
    });
    const before = await snapshot();

    const again = await seedTestAccounts({ password: "A-Completely-Different-Password", totpSecret: "KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU" });
    expect(again.every((r) => r.outcome === "already_exists")).toBe(true);
    expect(await snapshot()).toEqual(before);
  });

  it("never changes an existing account: its password, MFA and roles stay exactly as they were", async () => {
    const existing = await createAdmin({ email: SEED_ADMINS[0].email, roles: ["compliance_admin"] });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: existing.user.id }, include: { userRoles: true } });

    const results = await seedTestAccounts(SECRETS);
    expect(results.find((r) => r.email === SEED_ADMINS[0].email)?.outcome).toBe("already_exists");

    const after = await prisma.user.findUniqueOrThrow({ where: { id: existing.user.id }, include: { userRoles: true } });
    expect(after.password).toBe(before.password);
    expect(after.twoFactorSecret).toBe(existing.totpSecret);
    expect(after.twoFactorSecret).not.toBe(SECRETS.totpSecret);
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(after.userRoles.map((r) => r.roleKey)).toEqual(["compliance_admin"]);
    // ...while the accounts that did not exist were still created.
    expect(results.filter((r) => r.outcome === "created").length).toBe(SEED_ADMINS.length); // investor + the other admins
  });

  it("never makes a second super admin", async () => {
    const owner = await createAdmin({ email: `someone-${randomUUID()}@test.example.local`, roles: ["super_admin"] });
    const results = await seedTestAccounts(SECRETS);
    const superSeed = results.find((r) => r.email === SEED_ADMINS[3].email)!;
    expect(superSeed.outcome).toBe("skipped");
    expect(superSeed.note).toMatch(/only one/);
    expect(await prisma.user.findUnique({ where: { email: SEED_ADMINS[3].email } })).toBeNull();
    expect(await prisma.userRole.count({ where: { roleKey: "super_admin" } })).toBe(1);
    expect((await prisma.userRole.findFirstOrThrow({ where: { roleKey: "super_admin" } })).userId).toBe(owner.user.id);
  });

  it("an investor that already exists is left alone too", async () => {
    const stranger = await prisma.user.create({ data: { email: SEED_INVESTOR.email, password: "not-a-real-hash", status: "active", emailVerified: true, createdAt: new Date(), updatedAt: new Date() } });
    const results = await seedTestAccounts(SECRETS);
    expect(results[0].outcome).toBe("already_exists");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: stranger.id } })).password).toBe("not-a-real-hash");
    expect(await prisma.investorProfile.count()).toBe(0);
  });
});

// ==========================================================================================
// The seeded investor's bank account: complete, in the current shape, and validated through Airwallex.
// The seed may finish an account it created itself and nobody has touched — never any other account.
// ==========================================================================================

const SEED_BANK_CALL = {
  entityType: "individual",
  firstName: "Oliver",
  lastName: "Testwell",
  bankCountry: "GB",
  iban: "GB29NWBK60161331926819",
  swiftBic: "NWBKGB2L",
  address: { street: "12 Example Street", city: "London", postcode: "EC1A 1BB", country: "GB" },
};

const seedAccount = () => prisma.investingAccount.findFirstOrThrow({ where: { investor: { user: { email: SEED_INVESTOR.email } } } });
const userRows = () => prisma.user.findMany({ orderBy: { email: "asc" }, include: { userRoles: true } });
const OTHER_SECRETS = { password: "A-Completely-Different-Password", totpSecret: "KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU" };
// An account in the shape the seed produced before names, a structured address and validation existed.
const OLD_SHAPE = {
  firstName: null,
  lastName: null,
  addressStreet: null,
  addressCity: null,
  addressPostcode: null,
  addressCountry: null,
  bankDetails: { bankName: "NatWest", country: "GB", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L", currency: "EWE" },
  detailsChangedAt: null,
  validationStatus: "not_validated" as const,
  validatedAt: null,
};

describe("the seeded bank account is validated through Airwallex", () => {
  it("is complete in the current shape and validated by Airwallex's own answer", async () => {
    await seedTestAccounts(SECRETS);
    expect(fakeAirwallex.validateCalls).toHaveLength(1);
    expect(fakeAirwallex.validateCalls[0]).toMatchObject(SEED_BANK_CALL);

    const account = await seedAccount();
    expect(account).toMatchObject({ firstName: "Oliver", lastName: "Testwell", legalName: "Oliver Testwell", addressStreet: "12 Example Street", addressCity: "London", addressPostcode: "EC1A 1BB", addressCountry: "GB", validationStatus: "validated" });
    expect(account.validatedAt).not.toBeNull();
    expect(account.detailsChangedAt).not.toBeNull();
    expect(await evaluateAccountReadiness(account)).toMatchObject({ complete: true, ready: true, issues: [] });
    // A valid GB IBAN (check digits and country) and a SWIFT/BIC with GB country letters.
    const bank = account.bankDetails as Record<string, string>;
    expect(ibanChecksumValid(bank.iban)).toBe(true);
    expect(bank.iban.startsWith("GB")).toBe(true);
    expect(bank.swiftBic.slice(4, 6)).toBe("GB");
  });

  it("saved not validated when Airwallex cannot be asked — and a later run validates it", async () => {
    fakeAirwallex.failNextValidate("unreachable");
    const first = await seedTestAccounts(SECRETS);
    expect(first[0]).toMatchObject({ outcome: "created", note: expect.stringMatching(/not validated/) });
    expect(await seedAccount()).toMatchObject({ validationStatus: "not_validated", validatedAt: null });

    const second = await seedTestAccounts(OTHER_SECRETS);
    expect(second[0].outcome).toBe("completed");
    expect(await seedAccount()).toMatchObject({ validationStatus: "validated", firstName: "Oliver" });
  });

  it("saved as refused, with the reason, when Airwallex refuses it", async () => {
    fakeAirwallex.failNextValidate("refuse");
    const first = await seedTestAccounts(SECRETS);
    expect(first[0].note).toMatch(/REFUSED/);
    const account = await seedAccount();
    expect(account.validationStatus).toBe("refused");
    expect(account.validationMessage).toBeTruthy();
    expect(account.validatedAt).toBeNull();
  });
});

describe("finishing an account the seed created itself", () => {
  it("brings an old-shaped seeded account up to date and validated — touching no password, MFA or role", async () => {
    await seedTestAccounts(SECRETS);
    const account = await seedAccount();
    await prisma.investingAccount.update({ where: { id: account.id }, data: OLD_SHAPE });
    const usersBefore = await userRows();
    fakeAirwallex.validateCalls.length = 0;

    const results = await seedTestAccounts(OTHER_SECRETS);
    expect(results[0]).toMatchObject({ email: SEED_INVESTOR.email, outcome: "completed" });
    expect(results.slice(1).every((r) => r.outcome === "already_exists")).toBe(true);

    const fixed = await seedAccount();
    expect(fixed).toMatchObject({ id: account.id, firstName: "Oliver", lastName: "Testwell", addressStreet: "12 Example Street", addressCity: "London", addressPostcode: "EC1A 1BB", addressCountry: "GB", validationStatus: "validated" });
    expect(fixed.detailsChangedAt).not.toBeNull();
    expect(fixed.bankDetails).toEqual(SEED_INVESTOR.bank); // whole, and the stale currency is gone
    expect(await evaluateAccountReadiness(fixed)).toMatchObject({ complete: true, ready: true });
    expect(fakeAirwallex.validateCalls).toHaveLength(1);

    // Every user — password hash, MFA, roles, even the update time — exactly as it was.
    expect(await userRows()).toEqual(usersBefore);
  });

  it("is idempotent: once complete and validated, the next run asks nobody and changes nothing", async () => {
    await seedTestAccounts(SECRETS);
    await prisma.investingAccount.update({ where: { id: (await seedAccount()).id }, data: OLD_SHAPE });
    await seedTestAccounts(SECRETS);
    const done = await seedAccount();
    fakeAirwallex.validateCalls.length = 0;

    const again = await seedTestAccounts(SECRETS);
    expect(again.every((r) => r.outcome === "already_exists")).toBe(true);
    expect(fakeAirwallex.validateCalls).toHaveLength(0);
    expect(await seedAccount()).toEqual(done);
  });
});

describe("accounts the seed did not create are never completed", () => {
  const incomplete = (investorId: string, fullName: string, extra: Record<string, unknown> = {}) =>
    prisma.investingAccount.create({ data: { investorId, type: "individual", legalName: fullName, bankDetails: { bankName: "Some Bank", country: "GB" }, validationStatus: "not_validated", ...extra } });

  it("another investor's incomplete account is left exactly as it is", async () => {
    const { investorProfile } = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    const account = await incomplete(investorProfile.id, "Bola Adeyemi");
    const before = await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } });
    await seedTestAccounts(SECRETS);
    await seedTestAccounts(OTHER_SECRETS);
    expect(await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).toEqual(before);
  });

  it("an investor who merely has the seed's email address is left alone, whatever their account looks like", async () => {
    // Registered by a person: a different name and no seed identity-document number.
    const person = await createApprovedInvestor({ email: SEED_INVESTOR.email, fullName: "Someone Real" });
    const account = await incomplete(person.investorProfile.id, "Someone Real");
    const before = await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } });
    const results = await seedTestAccounts(SECRETS);
    expect(results[0]).toMatchObject({ outcome: "already_exists", note: "left untouched" });
    expect(await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).toEqual(before);
    expect(fakeAirwallex.validateCalls).toHaveLength(0);

    // Even with the seed's name and document number, an account holding values the seed never wrote is not its own.
    await prisma.investorProfile.update({ where: { id: person.investorProfile.id }, data: { fullName: SEED_INVESTOR.fullName, identityDocumentNumber: SEED_INVESTOR.identityDocumentNumber } });
    await prisma.investingAccount.update({ where: { id: account.id }, data: { legalName: SEED_INVESTOR.fullName } });
    const before2 = await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect((await seedTestAccounts(SECRETS))[0].outcome).toBe("already_exists");
    expect(await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).toEqual(before2);
  });

  async function seededAndAged() {
    await seedTestAccounts(SECRETS);
    const account = await seedAccount();
    await prisma.investingAccount.update({ where: { id: account.id }, data: OLD_SHAPE });
    return { account: await seedAccount(), investor: await prisma.investorProfile.findFirstOrThrow({ where: { user: { email: SEED_INVESTOR.email } } }) };
  }

  it("a seeded account a person has changed since (a confirmed change on record) is no longer the seed's", async () => {
    const { account, investor } = await seededAndAged();
    await prisma.investingAccountChange.create({
      data: { investingAccountId: account.id, investorId: investor.id, kind: "change", changedFields: ["bankDetails.bankName"], oldMasked: {}, newMasked: {}, confirmedBy: investor.userId, createdAt: new Date() },
    });
    const before = await seedAccount();
    expect((await seedTestAccounts(OTHER_SECRETS))[0].outcome).toBe("already_exists");
    expect(await seedAccount()).toEqual(before);
  });

  it("nor is one with a change waiting for its code, or with a value the seed never wrote", async () => {
    const { account, investor } = await seededAndAged();
    await prisma.investingAccountPendingChange.create({
      data: { investorId: investor.id, investingAccountId: account.id, proposed: {}, codeHash: "0".repeat(64), lastSentAt: new Date(), expiresAt: new Date(Date.now() + 600_000), createdAt: new Date() },
    });
    const waiting = await seedAccount();
    expect((await seedTestAccounts(OTHER_SECRETS))[0].outcome).toBe("already_exists");
    expect(await seedAccount()).toEqual(waiting);
    await prisma.investingAccountPendingChange.deleteMany({});

    await prisma.investingAccount.update({ where: { id: account.id }, data: { bankDetails: { ...OLD_SHAPE.bankDetails, iban: "GB82WEST12345698765432" } } });
    const typed = await seedAccount();
    expect((await seedTestAccounts(OTHER_SECRETS))[0].outcome).toBe("already_exists");
    expect(await seedAccount()).toEqual(typed);
  });

  it("an investor with more than one account is not touched", async () => {
    const { investor } = await seededAndAged();
    await incomplete(investor.id, SEED_INVESTOR.fullName);
    const before = await prisma.investingAccount.findMany({ where: { investorId: investor.id }, orderBy: { id: "asc" } });
    expect((await seedTestAccounts(OTHER_SECRETS))[0].outcome).toBe("already_exists");
    expect(await prisma.investingAccount.findMany({ where: { investorId: investor.id }, orderBy: { id: "asc" } })).toEqual(before);
  });
});
