/**
 * Dev only: ONE Gold investment, active from 1 October 2025, left for a person to take through the admin side in admin-web (profit periods,
 * payouts, statements). Made through the REAL services on a moved clock, exactly as the demo seed makes its investments (scripts/lib/realDemoSeed.ts):
 * committed at the package minimum with yearly payouts (Gold's only option), signed, funded in full and its activation approved by the two seed admins (maker and
 * checker), all on that day, so its first yearly payout (1 October to 31 December 2025) is already due. Nothing after activation: no profit
 * period, payout or statement.
 *
 * The investor is "Oliver Testwell" when he can invest (approved, a bank account Airwallex validated, no agent, no Gold investment of his own),
 * else the first other demo investor who can. Their KYC is never touched. It refuses to start while Gold has any profit period, since the person
 * doing the walkthrough raises the first one. Re-runnable: kept in the demo manifest, it carries on from where it stopped and makes nothing twice.
 */
import { prisma } from "../../src/lib/prisma";
import { restoreClock } from "./movedClock";
import { loadActor, MATURITY_SEED_CHECKER_EMAIL, MATURITY_SEED_MAKER_EMAIL } from "./maturityScenarios";
import { driveInvestment, eligibleInvestors, iso, loadRealPackages, type Ctx, type Person } from "./realDemoSeed";
import type { ManifestStore } from "./demoManifest";

export const WALKTHROUGH_KEY = "inv:admin_walkthrough";
export const WALKTHROUGH_ROLE = "admin_walkthrough";
export const WALKTHROUGH_INVESTOR_NAME = "Oliver Testwell";
export const WALKTHROUGH_START = new Date(Date.UTC(2025, 9, 1));

export interface WalkthroughOptions {
  manifest: ManifestStore;
  investorName?: string;
  makerEmail?: string;
  checkerEmail?: string;
  log?: (line: string) => void;
}

export interface WalkthroughResult {
  investor: string;
  /** False when the named investor could not invest and another was chosen. */
  namedInvestor: boolean;
  reference: string;
  principal: string;
  payoutFrequency: string;
  startDate: string;
  maturityDate: string;
  resumed: boolean;
}

/** The investor: the one already chosen, else the named one, else the first eligible one with no Gold investment (commit would resume their draft). */
async function chooseInvestor(manifest: ManifestStore, goldId: string, name: string): Promise<{ person: Person; named: boolean }> {
  const pool = await eligibleInvestors(false);
  const chosen = manifest.person(WALKTHROUGH_ROLE);
  const known = chosen ? pool.find((p) => p.id === chosen) : undefined;
  if (known) return { person: known, named: known.fullName === name };
  const holders = new Set((await prisma.investment.findMany({ where: { packageId: goldId }, select: { investorId: true } })).map((i) => i.investorId));
  const free = pool.filter((p) => !holders.has(p.id));
  const person = free.find((p) => p.fullName === name) ?? free[0];
  if (!person) throw new Error("[walkthrough] There is no approved demo investor with a validated bank account and no Gold investment to use.");
  manifest.setPerson(WALKTHROUGH_ROLE, person.id);
  return { person, named: person.fullName === name };
}

export async function seedAdminWalkthrough(options: WalkthroughOptions): Promise<WalkthroughResult> {
  const log = options.log ?? (() => undefined);
  const name = options.investorName ?? WALKTHROUGH_INVESTOR_NAME;
  const gold = (await loadRealPackages()).gold;
  const report = async (resumed: boolean, person: Person, named: boolean): Promise<WalkthroughResult> => {
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id: options.manifest.id(WALKTHROUGH_KEY)! } });
    if (inv.status !== "active" || !inv.internalRef || !inv.payoutFrequency || !inv.startDate || !inv.maturityDate) throw new Error(`[walkthrough] ${inv.internalRef} is ${inv.status}, not active.`);
    return { investor: person.fullName, namedInvestor: named, reference: inv.internalRef, principal: inv.principal.toFixed(2), payoutFrequency: inv.payoutFrequency, startDate: iso(inv.startDate), maturityDate: iso(inv.maturityDate), resumed };
  };

  const existingId = options.manifest.id(WALKTHROUGH_KEY);
  const existing = existingId ? await prisma.investment.findUnique({ where: { id: existingId }, include: { investor: { select: { id: true, userId: true, fullName: true } } } }) : null;
  if (existing?.status === "active") {
    // Made already: report it. The person doing the walkthrough may have raised Gold's periods since, so they are not checked again.
    log(`${existing.internalRef} is already active; nothing made.`);
    return report(true, existing.investor, existing.investor.fullName === name);
  }

  const periods = await prisma.profitPeriod.findMany({ where: { packageId: gold.id }, select: { periodStart: true, periodEnd: true, status: true }, orderBy: { periodStart: "asc" } });
  if (periods.length > 0) {
    const list = periods.map((p) => `${iso(p.periodStart)} to ${iso(p.periodEnd)} (${p.status})`).join(", ");
    throw new Error(`[walkthrough] Stopped: ${gold.name} already has profit periods: ${list}. Nothing was made.`);
  }
  if (!(await prisma.esignTemplate.findFirst({ where: { status: "active" }, select: { id: true } }))) {
    throw new Error("[walkthrough] There is no active agreement template to sign. Set it up first (npm run dev:esign-template).");
  }

  const { person, named } = existing ? { person: existing.investor, named: existing.investor.fullName === name } : await chooseInvestor(options.manifest, gold.id, name);
  if (!named) log(`${name} cannot invest in ${gold.name} (approved, validated bank account, no agent, no Gold investment); using ${person.fullName} instead.`);

  const maker = await loadActor(options.makerEmail ?? MATURITY_SEED_MAKER_EMAIL, "finance_admin");
  const checker = await loadActor(options.checkerEmail ?? MATURITY_SEED_CHECKER_EMAIL, "admin");
  const ctx: Ctx = { today: WALKTHROUGH_START, maker, checker, checker2: checker, manifest: options.manifest, pkg: { gold } as Ctx["pkg"], investors: [person], agentInvestors: [], log };
  try {
    await driveInvestment(ctx, { key: WALKTHROUGH_KEY, person, pkg: gold, principal: gold.minInvestment.toFixed(2), frequency: "yearly", start: WALKTHROUGH_START, upTo: "active" });
  } finally {
    restoreClock();
  }
  const result = await report(Boolean(existing), person, named);
  if (result.startDate !== iso(WALKTHROUGH_START)) throw new Error(`[walkthrough] ${result.reference} started on ${result.startDate}, not ${iso(WALKTHROUGH_START)}.`);
  options.manifest.markDone("walkthrough:admin");
  return result;
}
