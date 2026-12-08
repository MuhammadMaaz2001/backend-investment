import { prisma } from "../../src/lib/prisma";
import { hashPassword } from "../../src/lib/password";
import { checkWithAirwallex, type AirwallexCheck } from "../../src/investors/bank/airwallexCheck";
import { evaluateBankAccount } from "../../src/investors/bank/evaluate";
import type { BankAccountShape } from "../../src/investors/bank/types";
import { isRichTextEffectivelyEmpty } from "../../src/lib/richText";
import { assertLocalDatabaseUrl } from "./localDbGuard";
import { ensureSeedPackage, loadActor, signAgreement, type Actor } from "./maturityScenarios";
import { MATURITY_SEED_CHECKER_EMAIL, MATURITY_SEED_MAKER_EMAIL } from "./maturityScenarios";

/**
 * Dev only: puts a pooled-investment situation in the development database for the admin and investor screens to be looked at, built by the REAL
 * services (commit with the pooling disclaimer, e-sign, funds received, pool creation) rather than by writing rows. Re-runnable: whatever is already
 * there is reported and left alone.
 *
 *   - a pooling disclaimer, ONLY if none has been written: a placeholder that says in its first words that it is not legal text
 *   - three throwaway investors (pool-seed-N@example.test), identity checks approved, a complete bank account validated by Airwallex's sandbox
 *   - in ONE dev package ("[Dev seed] Pooled investments", minimum $50,000), each investor's pooling-accepted investment under that minimum:
 *       Pooled Investor One    $20,000  funded     (shows "Funded — waiting for pool")
 *       Pooled Investor Two    $20,000  funded     (shows "Funded — waiting for pool")
 *       Pooled Investor Three  $15,000  signed, awaiting its payment
 *   - ONE pool, made by the seed finance admin from those three: $55,000 reaches the $50,000 a pool needs, so it becomes ready (and raises its single
 *     approval) the moment the third investor's money arrives: `npm run dev:simulate-deposit -- --reference <the third BX- reference> --amount 15000`
 *
 * To see the Unassigned list instead, take a member out of the pool on the pool's page. The investors' passwords are DEV_SEED_PASSWORD, never printed.
 * Accounts with audit history are removed with `cleanup-test-accounts --keep-audit-history`.
 */

export const POOL_SEED_PACKAGE = "[Dev seed] Pooled investments";
export const POOL_SEED_CATEGORY = "[Dev seed] Pooled investments";
export const POOL_SEED_EMAIL_DOMAIN = "example.test";

/** The placeholder, opening with the words that say what it is. Replaced by the real text through the admin screen; never overwritten by this seed. */
export const POOL_SEED_DISCLAIMER_HTML =
  "<p><strong>DEV TEST — not legal text.</strong></p><p>This placeholder only lets the pooled-investment screens be tried on a development machine. It is not a disclaimer, it was not written or reviewed by anyone, and it must be replaced by the real wording before any real investor sees pooling.</p>";

interface InvestorSpec {
  key: string;
  email: string;
  fullName: string;
  firstName: string;
  lastName: string;
  identityDocumentNumber: string;
  principal: string;
  funded: boolean;
}

export const POOL_SEED_INVESTORS: InvestorSpec[] = [
  { key: "funded_one", email: `pool-seed-1@${POOL_SEED_EMAIL_DOMAIN}`, fullName: "Pooled Investor One", firstName: "Pooled", lastName: "One", identityDocumentNumber: "POOLSEED0001", principal: "20000.00", funded: true },
  { key: "funded_two", email: `pool-seed-2@${POOL_SEED_EMAIL_DOMAIN}`, fullName: "Pooled Investor Two", firstName: "Pooled", lastName: "Two", identityDocumentNumber: "POOLSEED0002", principal: "20000.00", funded: true },
  { key: "awaiting_funds", email: `pool-seed-3@${POOL_SEED_EMAIL_DOMAIN}`, fullName: "Pooled Investor Three", firstName: "Pooled", lastName: "Three", identityDocumentNumber: "POOLSEED0003", principal: "15000.00", funded: false },
];

const BANK = { bankName: "NatWest", country: "GB", accountNumber: "31926819", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" };
const ADDRESS = { street: "12 Example Street", city: "London", state: null, postcode: "EC1A 1BB", country: "GB" };
const FREQUENCY = "quarterly" as const;

export function assertPoolSeedAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string }): void {
  if ((env.NODE_ENV ?? "") !== "development") {
    throw new Error(`[pool-seed] Refusing to run unless NODE_ENV is exactly "development" (it is "${env.NODE_ENV ?? ""}"). The pool seed is for local development only.`);
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
}

/** The password every throwaway investor gets, from the environment and never printed. */
export function readSeedPassword(env: { DEV_SEED_PASSWORD?: string }): string {
  const password = env.DEV_SEED_PASSWORD ?? "";
  if (password.length < 12) throw new Error("[pool-seed] Set DEV_SEED_PASSWORD (at least 12 characters) in your environment. It is the password the throwaway investors get, and it is never printed.");
  return password;
}

export type ValidateAccount = (shape: BankAccountShape) => Promise<AirwallexCheck>;

function accountShape(spec: InvestorSpec): BankAccountShape {
  return { kind: "individual", legalName: spec.fullName, firstName: spec.firstName, lastName: spec.lastName, address: ADDRESS, bankDetails: { ...BANK, localClearingCode: null, additionalDetails: null } };
}

function validationFields(check: AirwallexCheck, now: Date) {
  if (check.outcome === "validated") return { validationStatus: "validated" as const, validatedAt: now, validationMessage: null };
  if (check.outcome === "refused") return { validationStatus: "refused" as const, validatedAt: null, validationMessage: check.message };
  return { validationStatus: "not_validated" as const, validatedAt: null, validationMessage: null };
}

export interface InvestorReport {
  key: string;
  email: string;
  account: "created" | "already_exists";
  bank: string;
  internalRef: string | null;
  investmentId: string | null;
  principal: string;
  status: string | null;
  investment: "built" | "already_there" | "left_unfinished";
  note?: string;
}

/** An approved investor with a complete, validated bank account — the same rows the dev account seed writes, with the person's own details. */
async function ensureInvestor(spec: InvestorSpec, passwordHash: string, validate: ValidateAccount): Promise<{ user: { id: string }; investorId: string; created: boolean; bank: string }> {
  const existing = await prisma.user.findUnique({ where: { email: spec.email }, select: { id: true, investorProfile: { select: { id: true, kycStatus: true } } } });
  if (existing?.investorProfile) return { user: { id: existing.id }, investorId: existing.investorProfile.id, created: false, bank: "left as it is" };
  if (existing) throw new Error(`${spec.email} exists but is not an investor, so this seed will not use it.`);

  const issues = evaluateBankAccount(accountShape(spec));
  if (issues.length > 0) throw new Error(`[pool-seed] The seed's bank account no longer passes the bank-details rules: ${issues.map((i) => i.message).join(" ")}`);
  const now = new Date();
  const check = await validate(accountShape(spec)); // outside the transaction; unreachable is saved as not yet validated
  const { user, investor } = await prisma.$transaction(async (tx) => {
    const u = await tx.user.create({ data: { email: spec.email, password: passwordHash, status: "active", emailVerified: true, createdAt: now, updatedAt: now } });
    const inv = await tx.investorProfile.create({
      data: {
        userId: u.id,
        fullName: spec.fullName,
        phone: "+447700900124",
        country: "GB",
        nationality: "GB",
        address: "12 Example Street, London, EC1A 1BB, United Kingdom",
        identityDocumentType: "passport",
        identityDocumentNumber: spec.identityDocumentNumber,
        kycStatus: "approved",
        createdAt: now,
        updatedAt: now,
      },
    });
    await tx.userRole.create({ data: { userId: u.id, roleKey: "investor" } });
    const kyc = await tx.kycProfile.create({
      data: {
        investorId: inv.id,
        kycType: "individual",
        status: "approved",
        currentStep: "review",
        fullLegalName: spec.fullName,
        dateOfBirth: new Date("1988-03-21"),
        nationality: "GB",
        countryOfResidence: "GB",
        countryOfCitizenship: "GB",
        expectedInvestmentAmount: "20000",
        declarationAccepted: true,
        declarationAcceptedAt: now,
        submittedAt: now,
        approvedAt: now,
        updatedAt: now,
      },
    });
    await tx.kycIndividualDetails.create({ data: { kycProfileId: kyc.id, residentialAddress: "12 Example Street, London, EC1A 1BB, United Kingdom" } });
    await tx.investingAccount.create({
      data: {
        investorId: inv.id,
        type: "individual",
        legalName: spec.fullName,
        firstName: spec.firstName,
        lastName: spec.lastName,
        addressStreet: ADDRESS.street,
        addressCity: ADDRESS.city,
        addressState: null,
        addressPostcode: ADDRESS.postcode,
        addressCountry: ADDRESS.country,
        bankDetails: BANK,
        detailsChangedAt: now,
        ...validationFields(check, now),
      },
    });
    return { user: u, investor: inv };
  });
  const bank = check.outcome === "validated" ? "validated by Airwallex's sandbox" : check.outcome === "refused" ? "REFUSED by Airwallex" : "not validated (Airwallex could not be asked)";
  return { user: { id: user.id }, investorId: investor.id, created: true, bank };
}

async function ensureDisclaimer(admin: Actor): Promise<{ outcome: "authored" | "left_as_it_is"; version: number }> {
  const row = await prisma.poolingSettings.findFirst({ where: { id: true } });
  if (row?.disclaimerHtml && !isRichTextEffectivelyEmpty(row.disclaimerHtml)) return { outcome: "left_as_it_is", version: row.version };
  const { saveDisclaimer } = await import("../../src/pools/settings");
  const saved = await saveDisclaimer({ actorId: admin.id, ip: null }, admin.roles, { html: POOL_SEED_DISCLAIMER_HTML });
  return { outcome: "authored", version: saved.settings.version };
}

export interface PoolSeedReport {
  disclaimer: { outcome: "authored" | "left_as_it_is"; version: number };
  packageName: string;
  investors: InvestorReport[];
  pool: { outcome: "built" | "already_there" | "not_built"; internalRef: string | null; status: string | null; members: number; note?: string };
}

export interface PoolSeedOptions {
  password: string;
  makerEmail?: string;
  adminEmail?: string;
  validate?: ValidateAccount;
  log?: (line: string) => void;
}

export async function seedPoolScenarios(options: PoolSeedOptions): Promise<PoolSeedReport> {
  const log = options.log ?? (() => undefined);
  const validate = options.validate ?? checkWithAirwallex;
  const maker = await loadActor(options.makerEmail ?? MATURITY_SEED_MAKER_EMAIL, "finance_admin");
  const admin = await loadActor(options.adminEmail ?? MATURITY_SEED_CHECKER_EMAIL, "admin");
  if (!(await prisma.esignTemplate.findFirst({ where: { status: "active" }, select: { id: true } }))) {
    throw new Error("There is no active agreement template to sign. Set it up first (npm run dev:esign-template).");
  }

  const disclaimer = await ensureDisclaimer(admin);
  log(`  pooling disclaimer: ${disclaimer.outcome === "authored" ? "wrote the dev placeholder" : "one is already written, left as it is"} (version ${disclaimer.version})`);

  const pkg = await ensureSeedPackage(POOL_SEED_PACKAGE, {
    categoryName: POOL_SEED_CATEGORY,
    about: "<p>A development package used only to demonstrate pooled investments. It is not a real offering.</p>",
  });
  if (pkg.status !== "published") throw new Error(`The dev package "${POOL_SEED_PACKAGE}" is ${pkg.status}, so nothing can be started on it.`);

  const { commit, getFundingInstructions } = await import("../../src/investments/service");
  const { recordFundsReceived } = await import("../../src/investments/activation");
  const passwordHash = await hashPassword(options.password);

  const reports: InvestorReport[] = [];
  for (const spec of POOL_SEED_INVESTORS) {
    const who = await ensureInvestor(spec, passwordHash, validate);
    const base = { key: spec.key, email: spec.email, account: who.created ? ("created" as const) : ("already_exists" as const), bank: who.bank, principal: spec.principal };
    const there = await prisma.investment.findFirst({ where: { investorId: who.investorId, packageId: pkg.id, status: { not: "cancelled" } }, orderBy: { createdAt: "asc" } });
    if (there) {
      const finished = there.status !== "draft";
      reports.push({ ...base, internalRef: there.internalRef, investmentId: there.id, status: there.status, investment: finished ? "already_there" : "left_unfinished", note: finished ? "left as it is" : "never signed: the investor's own unfinished work is not touched" });
      continue;
    }
    const { investment } = await commit(who.user.id, {
      packageId: pkg.id,
      principal: spec.principal,
      payoutFrequency: FREQUENCY,
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
      poolingAccepted: true,
      poolingDisclaimerVersion: disclaimer.version,
    });
    await signAgreement(who.user.id, investment.id, spec.fullName);
    await getFundingInstructions(who.user.id, investment.id);
    if (spec.funded) await recordFundsReceived(maker.id, maker.roles, investment.id, spec.principal);
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    log(`  ${spec.fullName}: ${row.internalRef} ${spec.principal} ${row.status}`);
    reports.push({ ...base, internalRef: row.internalRef, investmentId: row.id, status: row.status, investment: "built" });
  }

  // The pool: made from the three once, by the finance admin, only when none of them is in one yet.
  const ids = reports.map((r) => r.investmentId).filter((id): id is string => Boolean(id));
  const members = await prisma.investment.findMany({ where: { id: { in: ids } }, select: { id: true, poolId: true, status: true, pool: { select: { internalRef: true, status: true } } } });
  const alreadyIn = members.find((m) => m.poolId);
  let pool: PoolSeedReport["pool"];
  if (alreadyIn?.pool) {
    pool = { outcome: "already_there", internalRef: alreadyIn.pool.internalRef, status: alreadyIn.pool.status, members: members.filter((m) => m.poolId === alreadyIn.poolId).length, note: "left as it is" };
  } else if (members.length === POOL_SEED_INVESTORS.length) {
    const { createPool } = await import("../../src/pools/service");
    const made = await createPool({ actorId: maker.id, ip: null }, maker.roles, { investmentIds: ids });
    pool = { outcome: "built", internalRef: made.pool.internalRef, status: made.pool.status, members: made.pool.memberCount };
  } else {
    pool = { outcome: "not_built", internalRef: null, status: null, members: 0, note: "not all three investments exist, so there is nothing to pool" };
  }
  return { disclaimer, packageName: pkg.name, investors: reports, pool };
}
