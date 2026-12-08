import { prisma } from "../../src/lib/prisma";
import { hashPassword } from "../../src/lib/password";
import { assignRoles } from "../../src/users/roles";
import { checkWithAirwallex, type AirwallexCheck } from "../../src/investors/bank/airwallexCheck";
import { evaluateBankAccount } from "../../src/investors/bank/evaluate";
import type { BankAccountShape } from "../../src/investors/bank/types";
import { assertLocalDatabaseUrl } from "./localDbGuard";
import type { SeedSecrets } from "./devSeedGuard";
import { moveClockTo, restoreClock } from "./movedClock";
import { loadActor, signAgreement, MATURITY_SEED_CHECKER_EMAIL, MATURITY_SEED_MAKER_EMAIL, type Actor } from "./maturityScenarios";

/**
 * Dev only: a package whose investor page shows past performance, built by running the REAL services as of the days each step would really have
 * happened (a moved clock, scripts/lib/movedClock.ts), never by writing ledger, investment or period rows.
 *
 *   - "[Dev seed] Performance demo": fixed 2-year tenure, ROI range 16%-19%, investor share 70%, E-commerce trading 0.5 + Gold Trading 0.5,
 *     a short content section, a disclaimer and fake TEST receiving bank details; published.
 *   - six throwaway investors (perf-demo-N@example.test): identity checks approved with clear sanctions and PEP screening, a complete bank account
 *     checked by Airwallex's sandbox; each commits, signs, is funded (seed finance admin) and activated (seed admin) on a day in January-February 2025.
 *   - profit periods Q1-Q4 2025 at gross annual rates of 17%-20%, each raised by the seed finance admin, approved by the seed admin and accrued.
 *     With the 70% share every quarter is below the 16% floor, so each credits the floor and the company advances the shortfall (the returns engine's
 *     own rule): the 2025 figure is the floor.
 *   - the 2025 historical performance figure: raised by the seed admin and approved by a second seed admin (seed-admin-2@example.local, made here
 *     if missing), because only admin|super_admin may raise or approve one and the two must differ.
 *
 * Re-runnable: whatever exists is left as it is. Investments are only started while the package has no profit period (a later one would have
 * missed the published quarters). Passwords and the authenticator secret come from DEV_SEED_PASSWORD / DEV_SEED_TOTP_SECRET and are never printed.
 */

export const PERF_DEMO_PACKAGE = "[Dev seed] Performance demo";
export const PERF_DEMO_EMAIL_DOMAIN = "example.test";
export const PERF_DEMO_SECOND_ADMIN_EMAIL = "seed-admin-2@example.local";
export const PERF_DEMO_YEAR = 2025;

const CATEGORY_NAMES = ["E-commerce trading", "Gold trading"] as const;
const FREQUENCY = "yearly" as const; // the package's options are its categories' cadences: yearly and half-yearly
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const REMARKS = "Dev performance demo seed.";

interface InvestorSpec {
  n: number;
  firstName: string;
  lastName: string;
  principal: string;
  /** The activation day (UTC). */
  start: string;
}

const INVESTORS: InvestorSpec[] = [
  { n: 1, firstName: "Amelia", lastName: "Demo", principal: "50000.00", start: "2025-01-13" },
  { n: 2, firstName: "Benjamin", lastName: "Demo", principal: "75000.00", start: "2025-01-20" },
  { n: 3, firstName: "Charlotte", lastName: "Demo", principal: "100000.00", start: "2025-01-27" },
  { n: 4, firstName: "Daniel", lastName: "Demo", principal: "120000.00", start: "2025-02-03" },
  { n: 5, firstName: "Eleanor", lastName: "Demo", principal: "135000.00", start: "2025-02-10" },
  { n: 6, firstName: "Frederick", lastName: "Demo", principal: "150000.00", start: "2025-02-17" },
];

/** Gross annual rates (the investor's share is 70% of these). */
const QUARTERS = [
  { start: "2025-01-01", end: "2025-03-31", rate: "17.50" },
  { start: "2025-04-01", end: "2025-06-30", rate: "18.25" },
  { start: "2025-07-01", end: "2025-09-30", rate: "19.00" },
  { start: "2025-10-01", end: "2025-12-31", rate: "19.75" },
];

const BANK = { bankName: "NatWest", country: "GB", accountNumber: "31926819", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" };
const ADDRESS = { street: "12 Example Street", city: "London", state: null, postcode: "EC1A 1BB", country: "GB" };
const ADDRESS_LINE = "12 Example Street, London, EC1A 1BB, United Kingdom";

export function assertPerformanceDemoAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string }): void {
  if ((env.NODE_ENV ?? "") !== "development") {
    throw new Error(`[performance-demo] Refusing to run unless NODE_ENV is exactly "development" (it is "${env.NODE_ENV ?? ""}"). The demo seed is for local development only.`);
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
}

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
/** A moment on a given day at the given hour (UTC). */
const at = (d: Date, hour: number) => new Date(d.getTime() + hour * HOUR_MS);

export type ValidateAccount = (shape: BankAccountShape) => Promise<AirwallexCheck>;

export interface PerformanceDemoReport {
  packageId: string;
  packageCreated: boolean;
  secondAdminCreated: boolean;
  investorsCreated: number;
  investorsExisting: number;
  banksValidated: number;
  investmentsBuilt: number;
  investmentsExisting: number;
  investmentsSkipped: number;
  periodsPublished: number;
  periodsExisting: number;
  figure: { outcome: "published" | "already_published" | "blocked"; pct: string | null; label: string | null; blockers: string[] };
}

// ---------- accounts ----------

const fullName = (s: InvestorSpec) => `${s.firstName} ${s.lastName}`;
const emailOf = (s: InvestorSpec) => `perf-demo-${s.n}@${PERF_DEMO_EMAIL_DOMAIN}`;

function accountShape(s: InvestorSpec): BankAccountShape {
  return { kind: "individual", legalName: fullName(s), firstName: s.firstName, lastName: s.lastName, address: ADDRESS, bankDetails: { ...BANK, localClearingCode: null, additionalDetails: null } };
}

function validationFields(check: AirwallexCheck, when: Date) {
  if (check.outcome === "validated") return { validationStatus: "validated" as const, validatedAt: when, validationMessage: null };
  if (check.outcome === "refused") return { validationStatus: "refused" as const, validatedAt: null, validationMessage: check.message };
  return { validationStatus: "not_validated" as const, validatedAt: null, validationMessage: null };
}

/** A second admin, so the performance figure has a maker and a different checker. Made like the dev account seed's admins; an existing one is left as it is. */
async function ensureSecondAdmin(secrets: SeedSecrets): Promise<{ actor: Actor; created: boolean }> {
  const existing = await prisma.user.findUnique({ where: { email: PERF_DEMO_SECOND_ADMIN_EMAIL }, select: { id: true } });
  if (!existing) {
    const now = new Date();
    const user = await prisma.user.create({
      data: {
        email: PERF_DEMO_SECOND_ADMIN_EMAIL,
        password: await hashPassword(secrets.password),
        status: "active",
        emailVerified: true,
        twoFactorEnabled: true,
        twoFactorSecret: secrets.totpSecret,
        createdAt: now,
        updatedAt: now,
      },
    });
    await assignRoles(user.id, ["admin"]);
  }
  return { actor: await loadActor(PERF_DEMO_SECOND_ADMIN_EMAIL, "admin"), created: !existing };
}

/**
 * An approved investor (applicant screened clear for sanctions and PEP) with a complete bank account, dated a week before their investment. The
 * same rows the pool seed writes, plus the screening. Airwallex is asked in real time, outside the transaction; an unreachable sandbox is saved as
 * not yet validated.
 */
async function ensureInvestor(s: InvestorSpec, passwordHash: string, validate: ValidateAccount, compliance: Actor | null) {
  const email = emailOf(s);
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true, investorProfile: { select: { id: true, kycStatus: true } } } });
  if (existing?.investorProfile) {
    if (existing.investorProfile.kycStatus !== "approved") throw new Error(`${email} exists but its identity checks are not approved, so it cannot invest.`);
    return { userId: existing.id, investorId: existing.investorProfile.id, created: false, validated: false };
  }
  if (existing) throw new Error(`${email} exists but is not an investor, so this seed will not use it.`);

  const issues = evaluateBankAccount(accountShape(s));
  if (issues.length > 0) throw new Error(`[performance-demo] The seed's bank account no longer passes the bank-details rules: ${issues.map((i) => i.message).join(" ")}`);
  const check = await validate(accountShape(s));
  const when = at(addDays(day(s.start), -7), 9);

  const created = await prisma.$transaction(async (tx) => {
    const u = await tx.user.create({ data: { email, password: passwordHash, status: "active", emailVerified: true, createdAt: when, updatedAt: when } });
    const inv = await tx.investorProfile.create({
      data: {
        userId: u.id,
        fullName: fullName(s),
        phone: "+447700900125",
        country: "GB",
        nationality: "GB",
        address: ADDRESS_LINE,
        identityDocumentType: "passport",
        identityDocumentNumber: `PERFDEMO000${s.n}`,
        kycStatus: "approved",
        createdAt: when,
        updatedAt: when,
      },
    });
    await tx.userRole.create({ data: { userId: u.id, roleKey: "investor" } });
    const kyc = await tx.kycProfile.create({
      data: {
        investorId: inv.id,
        kycType: "individual",
        status: "approved",
        currentStep: "review",
        fullLegalName: fullName(s),
        dateOfBirth: new Date(Date.UTC(1975 + s.n * 2, s.n, 10 + s.n)),
        nationality: "GB",
        countryOfResidence: "GB",
        countryOfCitizenship: "GB",
        expectedInvestmentAmount: s.principal,
        declarationAccepted: true,
        declarationAcceptedAt: when,
        submittedAt: when,
        approvedAt: when,
        updatedAt: when,
      },
    });
    await tx.kycIndividualDetails.create({ data: { kycProfileId: kyc.id, residentialAddress: ADDRESS_LINE } });
    // The applicant is the only person a plain individual case must screen: sanctions and PEP, both clear.
    for (const screeningType of ["sanctions", "pep"] as const) {
      await tx.screeningResult.create({
        data: { kycProfileId: kyc.id, subjectType: "applicant", subjectId: null, screeningType, provider: "dev seed", result: "clear", reviewedBy: compliance?.id ?? null, reviewedAt: compliance ? when : null, createdAt: when },
      });
    }
    await tx.investingAccount.create({
      data: {
        investorId: inv.id,
        type: "individual",
        legalName: fullName(s),
        firstName: s.firstName,
        lastName: s.lastName,
        addressStreet: ADDRESS.street,
        addressCity: ADDRESS.city,
        addressState: null,
        addressPostcode: ADDRESS.postcode,
        addressCountry: ADDRESS.country,
        bankDetails: BANK,
        detailsChangedAt: when,
        ...validationFields(check, when),
      },
    });
    return { userId: u.id, investorId: inv.id };
  });
  return { ...created, created: true, validated: check.outcome === "validated" };
}

// ---------- the package ----------

async function ensurePackage(admin: Actor): Promise<{ id: string; created: boolean }> {
  const existing = await prisma.package.findFirst({ where: { name: PERF_DEMO_PACKAGE } });
  if (existing) {
    if (existing.status !== "published") throw new Error(`The dev package "${PERF_DEMO_PACKAGE}" is ${existing.status}, so nothing can be started on it. Publish it again or remove it.`);
    return { id: existing.id, created: false };
  }
  const packages = await import("../../src/packages/service");
  const { createPackageSchema, setAllocationsSchema, upsertContentSchema } = await import("../../src/packages/schema");

  const categories = [];
  for (const name of CATEGORY_NAMES) {
    const found = await prisma.category.findMany({ where: { name: { equals: name, mode: "insensitive" }, active: true }, select: { id: true } });
    if (found.length !== 1) throw new Error(`Expected exactly one active category named "${name}", found ${found.length}.`);
    categories.push(found[0]);
  }

  const actor = { id: admin.id, ip: null, userAgent: "dev performance demo seed" };
  const { package: created } = await packages.createPackage(
    createPackageSchema.parse({
      name: PERF_DEMO_PACKAGE,
      subtitle: "Development data: a package with a published performance year",
      isDynamic: false,
      tenureYears: 2,
      minInvestment: "50000.00",
      roiMin: "16",
      roiMax: "19",
      defaultInvestorSharePct: "70",
      disclaimerText: "<p>Development data. Nothing here is a real investment, and past performance shown here is made up for testing.</p>",
      bankDetails: {
        bankName: "TEST Bank (dev seed)",
        accountName: "TEST Performance Demo",
        accountNumber: "TEST-PERF-0001",
        iban: "GB29NWBK60161331926819",
        swiftBic: "NWBKGB2L",
        bankAddress: "1 Test Street, London",
        city: "London",
        country: "GB",
        currency: "USD",
      },
    }),
    actor,
  );
  await packages.setAllocations(created.id, setAllocationsSchema.parse({ allocations: categories.map((c) => ({ categoryId: c.id, weight: "0.5000" })) }), actor);
  await packages.upsertContent(
    created.id,
    upsertContentSchema.parse({
      sections: [
        {
          blockType: "richtext",
          content:
            "<h2>About this package</h2><p>A development package that splits its capital evenly between e-commerce trading and gold trading. It exists only so the historical performance on the package page can be looked at. It is not a real offering.</p>",
        },
      ],
    }),
    actor,
  );
  await packages.publishPackage(created.id, {}, actor);
  return { id: created.id, created: true };
}

// ---------- one investment ----------

async function startInvestment(s: InvestorSpec, packageId: string, who: { userId: string }, maker: Actor, checker: Actor) {
  const { commit, getFundingInstructions } = await import("../../src/investments/service");
  const { recordFundsReceived } = await import("../../src/investments/activation");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  const start = day(s.start);
  try {
    moveClockTo(at(start, 8));
    const { investment } = await commit(who.userId, { packageId, principal: s.principal, payoutFrequency: FREQUENCY, professionalDeclarationAccepted: true, disclaimerAccepted: true });
    moveClockTo(at(start, 9));
    await signAgreement(who.userId, investment.id, fullName(s));
    await getFundingInstructions(who.userId, investment.id);
    moveClockTo(at(start, 10));
    const funds = await recordFundsReceived(maker.id, maker.roles, investment.id, s.principal);
    if (!funds.approvalRequest) throw new Error(`The deposit for ${investment.internalRef} did not raise an activation request (it was ${funds.blocked ? "blocked as a shortfall" : "not matched"}).`);
    moveClockTo(at(start, 11));
    await decideApprovalRequest(checker.id, checker.roles, funds.approvalRequest.id, "approved", { remarks: REMARKS });
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    if (row.status !== "active" || !row.startDate || iso(row.startDate) !== s.start) {
      throw new Error(`${row.internalRef} ended ${row.status} starting ${row.startDate ? iso(row.startDate) : "never"}, not active from ${s.start}.`);
    }
  } finally {
    restoreClock();
  }
}

// ---------- profit periods ----------

/** One quarter: created and raised by the maker, approved by the checker, accrued; whatever of that already happened is not repeated. */
async function ensureQuarter(packageId: string, q: (typeof QUARTERS)[number], maker: Actor, checker: Actor): Promise<"published" | "existing"> {
  const { createPeriod, raisePeriod } = await import("../../src/returns/periods");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  const { accruePeriod } = await import("../../src/returns/accrual");
  const nextDay = addDays(day(q.end), 1);
  const found = await prisma.profitPeriod.findFirst({ where: { packageId, periodStart: day(q.start), periodEnd: day(q.end), status: { not: "reversed" } } });
  const existed = found?.status === "published" && Boolean(found.accrualCompletedAt);
  try {
    if (!found) moveClockTo(at(nextDay, 9));
    const periodId = found?.id ?? (await createPeriod(maker.id, { packageId, periodStart: q.start, periodEnd: q.end, rateAnnual: q.rate })).period.id;
    let period = await prisma.profitPeriod.findUniqueOrThrow({ where: { id: periodId } });
    if (period.status === "draft") {
      moveClockTo(at(nextDay, 9));
      await raisePeriod(maker, period.id, {});
      period = await prisma.profitPeriod.findUniqueOrThrow({ where: { id: period.id } });
    }
    if (period.status === "pending_approval") {
      if (!period.approvalRequestId) throw new Error(`The profit period ${q.start} to ${q.end} is waiting for approval but names no request.`);
      moveClockTo(at(nextDay, 10));
      await decideApprovalRequest(checker.id, checker.roles, period.approvalRequestId, "approved", { remarks: REMARKS });
      period = await prisma.profitPeriod.findUniqueOrThrow({ where: { id: period.id } });
    }
    if (period.status !== "published") throw new Error(`The profit period ${q.start} to ${q.end} is ${period.status}, not published.`);
    if (!period.accrualCompletedAt) {
      moveClockTo(at(nextDay, 10));
      const outcome = await accruePeriod(period.id);
      if (outcome !== "accrued" && outcome !== "already_done") throw new Error(`The profit period ${q.start} to ${q.end} was published but accrual says "${outcome}".`);
    }
  } finally {
    restoreClock();
  }
  return existed ? "existing" : "published";
}

// ---------- the performance figure ----------

async function ensureFigure(packageId: string, maker: Actor, checker: Actor): Promise<PerformanceDemoReport["figure"]> {
  const { raisePerformanceYear, settleRejectedPerformance } = await import("../../src/packages/performance/service");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  const { assessYear, yearLabel } = await import("../../src/packages/performance/calc");
  const { getPerformanceSettings } = await import("../../src/packages/performance/settings");
  const { AppError } = await import("../../src/errors/AppError");

  await settleRejectedPerformance();
  const live = await prisma.packagePerformanceYear.findFirst({ where: { packageId, year: PERF_DEMO_YEAR, status: { in: ["pending_approval", "published"] } } });
  const labelOf = (r: { fromDate: Date }) => yearLabel({ year: PERF_DEMO_YEAR, from: r.fromDate, partial: iso(r.fromDate) !== `${PERF_DEMO_YEAR}-01-01` });
  if (live?.status === "published") {
    return { outcome: "already_published", pct: live.averageAnnualReturnPct.toFixed(1), label: labelOf(live), blockers: [] };
  }

  let requestId = live?.approvalRequestId ?? null;
  if (!live) {
    try {
      const raised = await raisePerformanceYear(maker, packageId, PERF_DEMO_YEAR, { actorId: maker.id, ip: null, userAgent: "dev performance demo seed" });
      requestId = raised.approvalRequest.id;
    } catch (err) {
      if (err instanceof AppError && err.code === "PERFORMANCE_NOT_READY") {
        const a = await assessYear(prisma, packageId, PERF_DEMO_YEAR, (await getPerformanceSettings()).minInvestors);
        return { outcome: "blocked", pct: a.figure?.averageAnnualReturnPct.toFixed(1) ?? null, label: null, blockers: a.blockers.map((b) => b.message) };
      }
      throw err;
    }
  }
  if (!requestId) throw new Error(`The ${PERF_DEMO_YEAR} figure is waiting for approval but names no request.`);
  await decideApprovalRequest(checker.id, checker.roles, requestId, "approved", { remarks: REMARKS });
  const row = await prisma.packagePerformanceYear.findFirstOrThrow({ where: { packageId, year: PERF_DEMO_YEAR, status: { in: ["pending_approval", "published"] } } });
  if (row.status !== "published") throw new Error(`The ${PERF_DEMO_YEAR} figure was approved but is ${row.status}.`);
  return { outcome: "published", pct: row.averageAnnualReturnPct.toFixed(1), label: labelOf(row), blockers: [] };
}

// ---------- entry point ----------

export interface PerformanceDemoOptions {
  secrets: SeedSecrets;
  validate?: ValidateAccount;
}

export async function seedPerformanceDemo(options: PerformanceDemoOptions): Promise<PerformanceDemoReport> {
  const validate = options.validate ?? checkWithAirwallex;
  const maker = await loadActor(MATURITY_SEED_MAKER_EMAIL, "finance_admin");
  const admin = await loadActor(MATURITY_SEED_CHECKER_EMAIL, "admin");
  const compliance = await prisma.user
    .findUnique({ where: { email: "seed-compliance-admin@example.local" }, select: { id: true } })
    .then((u) => (u ? { id: u.id, roles: ["compliance_admin"] } : null));
  if (!(await prisma.esignTemplate.findFirst({ where: { status: "active" }, select: { id: true } }))) {
    throw new Error("There is no active agreement template to sign. Set it up first (npm run dev:esign-template).");
  }

  const second = await ensureSecondAdmin(options.secrets);
  if (second.actor.id === admin.id) throw new Error("The second seed admin is the same person as the seed admin.");
  const pkg = await ensurePackage(admin);

  const report: PerformanceDemoReport = {
    packageId: pkg.id,
    packageCreated: pkg.created,
    secondAdminCreated: second.created,
    investorsCreated: 0,
    investorsExisting: 0,
    banksValidated: 0,
    investmentsBuilt: 0,
    investmentsExisting: 0,
    investmentsSkipped: 0,
    periodsPublished: 0,
    periodsExisting: 0,
    figure: { outcome: "blocked", pct: null, label: null, blockers: [] },
  };

  const passwordHash = await hashPassword(options.secrets.password);
  const hasPeriods = (await prisma.profitPeriod.count({ where: { packageId: pkg.id } })) > 0;
  for (const s of INVESTORS) {
    const who = await ensureInvestor(s, passwordHash, validate, compliance);
    if (who.created) report.investorsCreated += 1;
    else report.investorsExisting += 1;
    if (who.validated) report.banksValidated += 1;
    const there = await prisma.investment.findFirst({ where: { investorId: who.investorId, packageId: pkg.id, status: { not: "cancelled" } }, select: { id: true } });
    if (there) report.investmentsExisting += 1;
    else if (hasPeriods) report.investmentsSkipped += 1; // the package's quarters are already published: starting one in the past now would miss them
    else {
      await startInvestment(s, pkg.id, who, maker, admin);
      report.investmentsBuilt += 1;
    }
  }

  for (const q of QUARTERS) {
    if ((await ensureQuarter(pkg.id, q, maker, admin)) === "existing") report.periodsExisting += 1;
    else report.periodsPublished += 1;
  }

  report.figure = await ensureFigure(pkg.id, admin, second.actor);
  return report;
}
