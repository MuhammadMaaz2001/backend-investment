import { prisma } from "../../src/lib/prisma";
import { assertLocalDatabaseUrl } from "./localDbGuard";
import { clockNow, moveClockTo, restoreClock } from "./movedClock";
import { SEED_INVESTOR } from "./seedTestAccounts";

/**
 * Dev only: gives the seeded investor one investment in each state the maturity screens need, built by running the REAL services as of the
 * days each would really have happened (a moved clock, scripts/lib/movedClock.ts), never by writing rows. So every ledger entry is posted by the
 * ledger service and balances, every status change leaves its event, and the approvals have two different people.
 *
 *   maturing_soon            active; matures in about 20 days; the admins have been alerted, the investor has not been sent a notice
 *   matured_awaiting_choice  matured about 10 days ago and settled; the investor has not said what they want
 *   matured_with_plan        matured about 5 days ago and settled; the investor asked to reinvest and an admin confirmed the terms
 *   active_early_exit        active, 120 days in; free for the investor to ask for an early exit
 *
 * Each scenario has its OWN dev package ("[Dev seed] ..."): profit periods belong to a package and are applied to every investment in it, so a shared
 * package would have spread these across anyone else's. Running it again builds only what is missing: a scenario whose package already holds an
 * investment of the investor is reported and left as it is. The seed accounts must exist first (npm run dev:seed-test-accounts) and so must the
 * active agreement template (npm run dev:esign-template).
 */

export const SCENARIO_KEYS = ["maturing_soon", "matured_awaiting_choice", "matured_with_plan", "active_early_exit"] as const;
export type ScenarioKey = (typeof SCENARIO_KEYS)[number];

export const MATURITY_SEED_MAKER_EMAIL = "seed-finance-admin@example.local";
export const MATURITY_SEED_CHECKER_EMAIL = "seed-admin@example.local";

const DAY_MS = 24 * 60 * 60 * 1000;
const RATE = "22"; // 70% of 22% = 15.4%, inside the dev packages' 14-17% range: no buffer, no advance
const FREQUENCY = "quarterly" as const;
const HOUR_MS = 60 * 60 * 1000;

interface Spec {
  key: ScenarioKey;
  packageName: string;
  principal: string;
  /** Days from today to the maturity date, or null to place the start 120 days back instead. */
  maturesInDays: number | null;
  /** The days the investment is settled (and, for the last, a reinvestment is asked for and agreed). */
  settles: boolean;
  plan: boolean;
  noticeSent: boolean;
}

const SPECS: Spec[] = [
  { key: "maturing_soon", packageName: "[Dev seed] Maturing in 20 days", principal: "150000.00", maturesInDays: 20, settles: false, plan: false, noticeSent: false },
  { key: "matured_awaiting_choice", packageName: "[Dev seed] Matured, awaiting choice", principal: "100000.00", maturesInDays: -10, settles: true, plan: false, noticeSent: true },
  { key: "matured_with_plan", packageName: "[Dev seed] Matured, reinvestment agreed", principal: "120000.00", maturesInDays: -5, settles: true, plan: true, noticeSent: true },
  { key: "active_early_exit", packageName: "[Dev seed] Active, early exit possible", principal: "75000.00", maturesInDays: null, settles: false, plan: false, noticeSent: false },
];

export function assertMaturitySeedAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string }): void {
  if ((env.NODE_ENV ?? "") !== "development") {
    throw new Error(`[maturity-seed] Refusing to run unless NODE_ENV is exactly "development" (it is "${env.NODE_ENV ?? ""}"). The scenario seed is for local development only.`);
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
}

export interface ScenarioReport {
  key: ScenarioKey;
  outcome: "built" | "already_there";
  internalRef: string | null;
  investmentId: string | null;
  status: string | null;
  startDate: string | null;
  maturityDate: string | null;
  note?: string;
}

export interface SeedOptions {
  investorEmail?: string;
  makerEmail?: string;
  checkerEmail?: string;
  only?: ScenarioKey[];
  /** The real "today", for tests. */
  today?: Date;
  log?: (line: string) => void;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utcMidnight = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
const addYears = (d: Date, n: number) => {
  const r = new Date(d.getTime());
  r.setUTCFullYear(r.getUTCFullYear() + n);
  return r;
};
/** A moment on a given day at the given hour (UTC). */
const at = (day: Date, hour = 9) => new Date(utcMidnight(day).getTime() + hour * HOUR_MS);

/** The last day of the calendar quarter a day falls in. */
function quarterEnd(day: Date): Date {
  const q = Math.floor(day.getUTCMonth() / 3);
  return new Date(Date.UTC(day.getUTCFullYear(), q * 3 + 3, 0));
}

/** Contiguous windows from `from` through `through`, cut at calendar quarter ends. */
export function periodWindows(from: Date, through: Date): { start: Date; end: Date }[] {
  const out: { start: Date; end: Date }[] = [];
  let cursor = from;
  while (cursor.getTime() <= through.getTime()) {
    const end = quarterEnd(cursor).getTime() < through.getTime() ? quarterEnd(cursor) : through;
    out.push({ start: cursor, end });
    cursor = addDays(end, 1);
  }
  return out;
}

export interface Actor {
  id: string;
  roles: string[];
}

export async function loadActor(email: string, mustHold: string): Promise<Actor> {
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, status: true, userRoles: { select: { roleKey: true } } } });
  if (!user) throw new Error(`No account ${email} exists. Create the dev seed accounts first (npm run dev:seed-test-accounts).`);
  if (user.status !== "active") throw new Error(`${email} is not active.`);
  const roles = user.userRoles.map((r) => r.roleKey);
  if (!roles.includes(mustHold)) throw new Error(`${email} does not hold the ${mustHold} role this seed needs it to act as.`);
  return { id: user.id, roles };
}

// ---------- the dev packages ----------

/** A published dev package ("[Dev seed] ..."), made through the real catalog services; an existing one of that name is returned as it is. Also used by the pool seed. */
export async function ensureSeedPackage(name: string, options: { categoryName?: string; about?: string } = {}) {
  const { createCategory } = await import("../../src/categories/service");
  const packages = await import("../../src/packages/service");
  const { packageBankDetailsSchema } = await import("../../src/packages/schema");
  const { fieldsFromInput } = await import("../../src/packages/bankDetails");

  const existing = await prisma.package.findFirst({ where: { name } });
  if (existing) return existing;

  const spv = await prisma.spv.findFirst({ where: { active: true }, orderBy: { name: "asc" } });
  if (!spv) throw new Error("There is no SPV to put the dev packages under. Seed the reference data first (npm run db:seed).");
  const categoryName = options.categoryName ?? "[Dev seed] Maturity scenarios";
  const category = (await prisma.category.findFirst({ where: { name: categoryName, spvId: spv.id } })) ?? (await createCategory({ spvId: spv.id, name: categoryName, payoutCadence: FREQUENCY })).category;

  const { package: created } = await packages.createPackage({ name, isDynamic: false, tenureYears: 1, minInvestment: "50000.00", roiMin: "14", roiMax: "17" });
  await packages.setAllocations(created.id, { allocations: [{ categoryId: category.id, weight: "1.0000" }] });
  await packages.upsertContent(created.id, { sections: [{ blockType: "richtext", content: options.about ?? "<p>A development package used only to demonstrate maturity. It is not a real offering.</p>" }] });
  await packages.updatePackage(created.id, { disclaimerText: "<p>Development data. Nothing here is a real investment.</p>" });
  const bank = fieldsFromInput(
    packageBankDetailsSchema.parse({ bankName: "Dev Seed Bank", accountName: "Dev Seed Account", accountNumber: "DEV-SEED-0001", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L", bankAddress: "1 Dev Street, London", city: "London", country: "GB", currency: "USD" }),
  );
  await prisma.packageBankDetails.upsert({ where: { packageId: created.id }, create: { packageId: created.id, ...bank }, update: bank });
  await packages.publishPackage(created.id, {});
  return prisma.package.findUniqueOrThrow({ where: { id: created.id } });
}

// ---------- one investment's life ----------

export async function signAgreement(userId: string, investmentId: string, investorName: string) {
  const esign = await import("../../src/esign/service");
  const { envelope, fields } = await esign.startOrResumeEnvelope(userId, investmentId);
  const values: { fieldId: string; value?: string; signature?: { method: "typed"; text: string } }[] = [];
  for (const f of fields) {
    // The investor's own role only: the witness is left out (witnessPresent: false), and what the document fills in itself needs nothing from them.
    if (f.fillMode === "auto" || f.templateRoleKey === "witness") continue;
    if (f.fillMode === "signature") values.push({ fieldId: f.id, signature: { method: "typed", text: investorName } });
    else if (f.type === "checkbox") values.push({ fieldId: f.id, value: "true" });
    else if (f.type === "dropdown" || f.type === "radio_group") values.push({ fieldId: f.id, value: ((f.options as { choices?: string[] } | null)?.choices ?? [investorName])[0] });
    else if (f.type === "date_signed") values.push({ fieldId: f.id, value: iso(clockNow()) });
    else values.push({ fieldId: f.id, value: investorName });
  }
  await esign.signEnvelope(userId, envelope.id, { witnessPresent: false, values }, { ip: null, userAgent: "dev maturity seed" });
}

async function activateInvestment(spec: Spec, pkgId: string, investor: { id: string; userId: string; fullName: string }, maker: Actor, checker: Actor, start: Date) {
  const { commit, getFundingInstructions } = await import("../../src/investments/service");
  const { recordFundsReceived } = await import("../../src/investments/activation");
  const { decideApprovalRequest } = await import("../../src/approvals/service");

  moveClockTo(at(start, 8));
  const { investment } = await commit(investor.userId, { packageId: pkgId, principal: spec.principal, payoutFrequency: FREQUENCY, professionalDeclarationAccepted: true, disclaimerAccepted: true });
  const investmentId = investment.id;
  moveClockTo(at(start, 9));
  await signAgreement(investor.userId, investmentId, investor.fullName);
  await getFundingInstructions(investor.userId, investmentId);
  moveClockTo(at(start, 10));
  const funds = await recordFundsReceived(maker.id, maker.roles, investmentId, spec.principal);
  if (!funds.approvalRequest) throw new Error(`The deposit of ${spec.principal} did not raise an activation request (it was ${funds.blocked ? "blocked as a shortfall" : "not matched"}).`);
  moveClockTo(at(start, 11));
  await decideApprovalRequest(checker.id, checker.roles, funds.approvalRequest.id, "approved", { remarks: "Dev maturity seed." });
  return prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
}

async function publishWindow(pkgId: string, window: { start: Date; end: Date }, maker: Actor, checker: Actor) {
  const { createPeriod, raisePeriod } = await import("../../src/returns/periods");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  const { accruePeriod } = await import("../../src/returns/accrual");
  moveClockTo(at(addDays(window.end, 1), 9));
  const { period } = await createPeriod(maker.id, { packageId: pkgId, periodStart: iso(window.start), periodEnd: iso(window.end), rateAnnual: RATE });
  const raised = await raisePeriod(maker, period.id, {});
  moveClockTo(at(addDays(window.end, 1), 10));
  await decideApprovalRequest(checker.id, checker.roles, raised.approvalRequest.id, "approved", { remarks: "Dev maturity seed." });
  const outcome = await accruePeriod(period.id);
  if (outcome !== "accrued" && outcome !== "already_done") throw new Error(`Profit period ${iso(window.start)} to ${iso(window.end)} was published but accrual says "${outcome}".`);
}

async function buildScenario(spec: Spec, today: Date, investor: { id: string; userId: string; fullName: string }, maker: Actor, checker: Actor, log: (line: string) => void): Promise<ScenarioReport> {
  restoreClock(); // the package is made, and the "already there" check made, in real time
  const pkg = await ensureSeedPackage(spec.packageName);
  if (pkg.status !== "published") throw new Error(`The dev package "${spec.packageName}" is ${pkg.status}, so nothing can be started on it. Publish it again or give it another name.`);

  const there = await prisma.investment.findFirst({ where: { investorId: investor.id, packageId: pkg.id, status: { not: "cancelled" } }, orderBy: { createdAt: "asc" } });
  if (there) {
    return {
      key: spec.key,
      outcome: "already_there",
      internalRef: there.internalRef,
      investmentId: there.id,
      status: there.status,
      startDate: there.startDate ? iso(there.startDate) : null,
      maturityDate: there.maturityDate ? iso(there.maturityDate) : null,
      note: "left as it is" + (["active", "matured"].includes(there.status) ? "" : " (it was never finished: the investor's own unfinished work is not touched)"),
    };
  }

  const maturity = spec.maturesInDays !== null ? addDays(today, spec.maturesInDays) : addYears(addDays(today, -120), 1);
  const start = addYears(maturity, -1);
  log(`  ${spec.key}: starts ${iso(start)}, matures ${iso(maturity)}`);

  let investment = await activateInvestment(spec, pkg.id, investor, maker, checker, start);
  if (!investment.startDate || iso(investment.startDate) !== iso(start) || !investment.maturityDate || iso(investment.maturityDate) !== iso(maturity)) {
    throw new Error(`${investment.internalRef} was activated with dates ${investment.startDate ? iso(investment.startDate) : "none"} to ${investment.maturityDate ? iso(investment.maturityDate) : "none"}, not ${iso(start)} to ${iso(maturity)}.`);
  }

  // Profit: every day it earns while it matures, or up to the last whole quarter for one that is still running.
  const lastQuarterEnd = addDays(new Date(Date.UTC(today.getUTCFullYear(), Math.floor(today.getUTCMonth() / 3) * 3, 1)), -1);
  const through = spec.settles ? addDays(maturity, -1) : lastQuarterEnd;
  const windows = periodWindows(start, through);

  // In the order it would have happened: the admins are told 30 days ahead, then send the investor their notice (the periods that ended before that came first).
  const noticeDay = addDays(maturity, -28);
  const publishDay = (w: { end: Date }) => addDays(w.end, 1).getTime();
  const earlier = spec.noticeSent ? windows.filter((w) => publishDay(w) <= noticeDay.getTime()) : windows;
  const later = spec.noticeSent ? windows.filter((w) => publishDay(w) > noticeDay.getTime()) : [];
  for (const w of earlier) await publishWindow(pkg.id, w, maker, checker);
  if (spec.noticeSent) {
    const { sendMaturityNotice } = await import("../../src/maturity/adminService");
    moveClockTo(at(noticeDay, 9));
    await runPass(investment.id);
    await sendMaturityNotice({ actorId: checker.id, ip: null }, investment.id);
  }
  for (const w of later) await publishWindow(pkg.id, w, maker, checker);

  if (spec.maturesInDays !== null && spec.maturesInDays > 0) {
    // Still running: the admins have been alerted (it is within 30 days), and the investor has not been sent a notice.
    moveClockTo(at(today, 9));
    await runPass(investment.id);
  } else if (spec.settles) {
    moveClockTo(at(maturity, 12));
    await runPass(investment.id);
    const { raiseSettlement } = await import("../../src/maturity/settlement");
    const { decideApprovalRequest } = await import("../../src/approvals/service");
    moveClockTo(at(addDays(maturity, 1), 9));
    const raised = await raiseSettlement({ adminId: maker.id, roles: maker.roles }, investment.id, {});
    moveClockTo(at(addDays(maturity, 1), 10));
    await decideApprovalRequest(checker.id, checker.roles, raised.approvalRequestId, "approved", { remarks: "Dev maturity seed." });
    if (spec.plan) {
      const { requestMaturityOption } = await import("../../src/maturity/service");
      const { confirmReinvestmentPlan } = await import("../../src/maturity/reinvestment");
      moveClockTo(at(addDays(maturity, 2), 9));
      await requestMaturityOption(investor.userId, investment.id, { option: "reinvest", reinvest: { packageId: pkg.id, payoutFrequency: FREQUENCY } });
      moveClockTo(at(addDays(maturity, 2), 14));
      await confirmReinvestmentPlan({ adminId: checker.id, roles: checker.roles }, investment.id, { packageId: pkg.id, payoutFrequency: FREQUENCY });
    }
  }

  investment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
  return {
    key: spec.key,
    outcome: "built",
    internalRef: investment.internalRef,
    investmentId: investment.id,
    status: investment.status,
    startDate: investment.startDate ? iso(investment.startDate) : null,
    maturityDate: investment.maturityDate ? iso(investment.maturityDate) : null,
  };
}

/** The daily maturity pass, limited to this one investment and run as of the moved clock. */
async function runPass(investmentId: string) {
  const { runMaturityPass } = await import("../../src/maturity/job");
  return runMaturityPass(clockNow(), [investmentId]);
}

// ---------- entry point ----------

export async function seedMaturityScenarios(options: SeedOptions = {}): Promise<ScenarioReport[]> {
  const log = options.log ?? (() => undefined);
  const today = utcMidnight(options.today ?? new Date());
  const email = (options.investorEmail ?? SEED_INVESTOR.email).trim().toLowerCase();

  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, status: true, investorProfile: { select: { id: true, fullName: true, kycStatus: true } } } });
  if (!user?.investorProfile) throw new Error(`No investor ${email} exists. Create the dev seed accounts first (npm run dev:seed-test-accounts).`);
  if (user.investorProfile.kycStatus !== "approved") throw new Error(`${email} does not have approved identity checks, so they cannot invest.`);
  const maker = await loadActor(options.makerEmail ?? MATURITY_SEED_MAKER_EMAIL, "finance_admin");
  const checker = await loadActor(options.checkerEmail ?? MATURITY_SEED_CHECKER_EMAIL, "admin");
  if (!(await prisma.esignTemplate.findFirst({ where: { status: "active" }, select: { id: true } }))) {
    throw new Error("There is no active agreement template to sign. Set it up first (npm run dev:esign-template).");
  }
  const investor = { id: user.investorProfile.id, userId: user.id, fullName: user.investorProfile.fullName };

  const wanted = SPECS.filter((s) => !options.only || options.only.includes(s.key));
  const reports: ScenarioReport[] = [];
  try {
    for (const spec of wanted) reports.push(await buildScenario(spec, today, investor, maker, checker, log));
  } finally {
    restoreClock();
  }
  return reports;
}

