/**
 * Dev only: fills the real catalog (scripts/lib/realCatalogReset.ts keeps it) with realistic demo data, through the REAL services as of the days
 * each thing would really have happened (a moved clock, scripts/lib/movedClock.ts), never by writing money rows. Every ledger entry is posted by the
 * ledger service and balances; every status change leaves its event; approvals have two different people.
 *
 * It uses the investors, agents and admins that already exist in the dev database (their KYC is never touched):
 *   - Platinum    three investments activated about 13 months ago, paying quarterly, half-yearly and yearly, with every profit period published
 *   - Bronze      two one-year investments that matured 10 days ago and were settled: one withdrawn (paid), one reinvested into Gold
 *   - Silver      one investment that asked for an early exit, approved and settled
 *   - Multi-Asset Fund   three agent-referred investments: two commissions paid to the agent in one payment, a third accrued and waiting
 *   - Gold        a draft, a signed one waiting for funds, a funding shortfall and one waiting for its approval
 *   - Premium     three small investments pooled together and activated
 *   - payouts     one batch with a line per earning investment, approved, sent and paid
 *   - statements  last month's batch (waiting for approval), an earlier approved one with a correction, and one report of each kind
 *   - one open support ticket, and one or two "[Demo]" projects with a published update for every real category
 *
 * Each package has ONE timeline: profit periods belong to a package and apply to every investment in it, so an investment that earns is started
 * at the date its package's periods begin, and nothing that does not earn (a draft, an unfunded one) shares a timeline it would distort.
 *
 * Re-runnable: scripts/lib/demoManifest.ts keeps a record outside the repository of what was made, and every step looks at the database first, so a
 * rerun carries on from where it stopped and makes nothing twice. The sandbox never settles a transfer itself: the notice it would send is handled by
 * the same code the webhook route calls (as the agent seed does).
 */
import type { Package } from "../../src/generated/prisma/client";
import { prisma } from "../../src/lib/prisma";
import { isAirwallexSandboxHost } from "../../src/config/airwallexEnvironment";
import { assertLocalDatabaseUrl } from "./localDbGuard";
import { moveClockTo, restoreClock } from "./movedClock";
import { loadActor, periodWindows, signAgreement, MATURITY_SEED_CHECKER_EMAIL, MATURITY_SEED_MAKER_EMAIL, type Actor } from "./maturityScenarios";
import { normName } from "./realCatalogReset";
import type { ManifestStore } from "./demoManifest";

export function assertRealDemoSeedAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string; APP_ENV?: string; AIRWALLEX_BASE_URL?: string }): void {
  if ((env.NODE_ENV ?? "") !== "development") throw new Error(`[demo-seed] Refusing to run unless NODE_ENV is exactly "development". The demo seed is for local development only.`);
  if (["staging", "production"].includes((env.APP_ENV ?? "").toLowerCase())) throw new Error("[demo-seed] Refusing to run in staging or production.");
  if (!env.DATABASE_URL) throw new Error("[demo-seed] DATABASE_URL is not set. Refusing to run.");
  try {
    new URL(env.DATABASE_URL);
  } catch {
    throw new Error("[demo-seed] DATABASE_URL is not a valid connection string. Refusing to run.");
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
  if (!env.AIRWALLEX_BASE_URL || !isAirwallexSandboxHost(env.AIRWALLEX_BASE_URL)) {
    throw new Error("[demo-seed] Refusing to run: the demo sends transfers, and AIRWALLEX_BASE_URL is not an Airwallex sandbox host.");
  }
}

// ---------- the catalog and the people ----------

export const PACKAGE_NAMES = {
  bronze: "Bronze",
  silver: "Silver",
  gold: "Gold",
  platinum: "Platinum",
  premium: "Premium",
  maf: "Multi-Asset Fund",
} as const;
export type PackageKey = keyof typeof PACKAGE_NAMES;

export const DEMO_PROJECTS: Record<string, { name: string; city: string; country: string; about: string; update: { title: string; body: string } }[]> = {
  "Gold Trading": [
    { name: "[Demo] Dubai bullion desk", city: "Dubai", country: "AE", about: "A trading desk buying and selling physical gold bars.", update: { title: "[Demo] Quarter inventory counted", body: "The desk's gold inventory was counted and matched to the records." } },
    { name: "[Demo] London vault partnership", city: "London", country: "GB", about: "Allocated storage for the physical gold the desk holds.", update: { title: "[Demo] Vault audit passed", body: "The vault operator's annual audit was completed without findings." } },
  ],
  "Gold Mining": [{ name: "[Demo] Kakamega processing site", city: "Kakamega", country: "KE", about: "An ore processing site.", update: { title: "[Demo] Output up on last quarter", body: "The site processed more ore this quarter than the one before." } }],
  "Real estate development & contracting": [
    { name: "[Demo] Business Bay tower", city: "Dubai", country: "AE", about: "A residential tower under construction.", update: { title: "[Demo] Structure reached level 18", body: "The concrete structure has reached the eighteenth level." } },
    { name: "[Demo] Karachi apartments", city: "Karachi", country: "PK", about: "A mid-rise apartment block.", update: { title: "[Demo] Finishing started", body: "Interior finishing has started on the lower floors." } },
  ],
  "Commodities trading": [{ name: "[Demo] Jebel Ali storage", city: "Dubai", country: "AE", about: "Warehousing for traded food commodities.", update: { title: "[Demo] New shipment received", body: "A shipment of rice arrived and was stored." } }],
  "E-commerce trading": [{ name: "[Demo] Fulfilment hub", city: "Dubai", country: "AE", about: "A fulfilment hub for online orders.", update: { title: "[Demo] Orders up 12%", body: "Order volume grew on the previous quarter." } }],
};

export const PERSON_ROLES = ["plat_q", "plat_h", "plat_y", "gold_draft", "gold_signed", "gold_short", "gold_pending", "silver_exit", "bronze_withdraw", "bronze_reinvest", "pool_1", "pool_2", "pool_3"] as const;
export const AGENT_PERSON_ROLES = ["agent_paid", "agent_accrued", "agent_new", "agent_accrued_new"] as const;

export interface Person {
  id: string;
  userId: string;
  fullName: string;
}

/** Approved, active investors with a bank account Airwallex validated, on a throwaway address, with no agent (`agent` false) or with one (`agent` true). */
export async function eligibleInvestors(agent: boolean): Promise<Person[]> {
  const rows = await prisma.investorProfile.findMany({
    where: {
      kycStatus: "approved",
      user: { status: "active", email: { endsWith: "@example.test" } },
      investingAccounts: { some: { validationStatus: "validated" } },
      referredByAgentId: agent ? { not: null } : null,
    },
    select: { id: true, userId: true, fullName: true },
    orderBy: { id: "asc" },
  });
  return rows;
}

/** The person for a role: the one already chosen for it, else the next in line. Stable across reruns through the manifest. */
export function assignPerson(manifest: ManifestStore, role: string, pool: Person[], roles: readonly string[]): Person {
  if (pool.length === 0) throw new Error(`[demo-seed] There is no investor to play the part of "${role}".`);
  const chosen = manifest.person(role);
  const known = chosen ? pool.find((p) => p.id === chosen) : undefined;
  if (known) return known;
  const person = pool[roles.indexOf(role) % pool.length];
  manifest.setPerson(role, person.id);
  return person;
}

// ---------- dates ----------

const DAY_MS = 24 * 60 * 60 * 1000;
export const iso = (d: Date) => d.toISOString().slice(0, 10);
export const utcMidnight = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
const addYears = (d: Date, n: number) => {
  const r = new Date(d.getTime());
  r.setUTCFullYear(r.getUTCFullYear() + n);
  return r;
};
const at = (day: Date, hour: number) => new Date(utcMidnight(day).getTime() + hour * 60 * 60 * 1000);
/** The last day of the most recent calendar quarter that has ended before `today`. */
export const lastQuarterEnd = (today: Date) => addDays(new Date(Date.UTC(today.getUTCFullYear(), Math.floor(today.getUTCMonth() / 3) * 3, 1)), -1);

// ---------- the context ----------

export interface Ctx {
  today: Date;
  maker: Actor;
  checker: Actor;
  /** A second approver, for a step that needs someone other than the first checker. */
  checker2: Actor;
  manifest: ManifestStore;
  pkg: Record<PackageKey, Package>;
  investors: Person[];
  agentInvestors: Person[];
  log: (line: string) => void;
}

const REMARKS = "Dev demo seed.";

async function decide(actor: Actor, requestId: string): Promise<void> {
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  await decideApprovalRequest(actor.id, actor.roles, requestId, "approved", { remarks: REMARKS });
}

async function pendingRequest(entityType: string, entityId: string, action?: string) {
  return prisma.approvalRequest.findFirst({ where: { entityType: entityType as never, entityId, status: "pending", ...(action ? { action } : {}) }, orderBy: { createdAt: "desc" } });
}

/** The gross annual rate that puts the investor's share (70%) in the middle of the investment's frozen range, so nothing needs the buffer or an advance. */
export async function rateFor(packageId: string, tenure?: number): Promise<string> {
  const inv = await prisma.investment.findFirst({ where: { packageId, roiMinAnnual: { not: null }, ...(tenure ? { chosenTenureYears: tenure } : {}) }, select: { roiMinAnnual: true, roiMaxAnnual: true } });
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: packageId }, select: { defaultInvestorSharePct: true } });
  if (!inv?.roiMinAnnual || !inv.roiMaxAnnual) throw new Error("[demo-seed] No investment with a frozen range yet to take the rate from.");
  const share = Number(pkg.defaultInvestorSharePct) / 100;
  const mid = (Number(inv.roiMinAnnual) + Number(inv.roiMaxAnnual)) / 2;
  return (Math.round((mid / share) * 10) / 10).toString();
}

// ---------- one investment's life, resumable from any status ----------

export type UpTo = "draft" | "signed" | "shortfall" | "pending_approval" | "funded" | "active";

export interface DriveOptions {
  key: string;
  person: Person;
  pkg: Package;
  principal: string;
  frequency: "quarterly" | "half_yearly" | "yearly";
  tenure?: number;
  /** The day it happens (the moved clock), or none for today. */
  start?: Date;
  upTo: UpTo;
  /** What the bank received, for a shortfall. */
  received?: string;
  pooling?: { version: number };
}

const stepClock = (start: Date | undefined, hour: number) => (start ? moveClockTo(at(start, hour)) : restoreClock());

/** Takes (or resumes) an investment as far as `upTo`: committed, signed, funded, approved. Returns it as it stands. */
export async function driveInvestment(ctx: Ctx, o: DriveOptions) {
  const { commit, getFundingInstructions } = await import("../../src/investments/service");
  const { recordFundsReceived } = await import("../../src/investments/activation");

  let id = ctx.manifest.id(o.key);
  if (!id) {
    stepClock(o.start, 8);
    const { investment } = await commit(o.person.userId, {
      packageId: o.pkg.id,
      principal: o.principal,
      payoutFrequency: o.frequency,
      chosenTenureYears: o.tenure,
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
      ...(o.pooling ? { poolingAccepted: true, poolingDisclaimerVersion: o.pooling.version } : {}),
    });
    id = investment.id;
    ctx.manifest.setId(o.key, id);
  }
  const reload = () => prisma.investment.findUniqueOrThrow({ where: { id: id! } });
  let inv = await reload();
  if (inv.status === "draft") {
    if (o.upTo === "draft") return inv;
    stepClock(o.start, 9);
    await signAgreement(o.person.userId, id, o.person.fullName);
    await getFundingInstructions(o.person.userId, id);
    inv = await reload();
  }
  if (inv.status === "pending_funding") {
    if (o.upTo === "signed") return inv;
    stepClock(o.start, 10);
    await recordFundsReceived(ctx.maker.id, ctx.maker.roles, id, o.upTo === "shortfall" ? (o.received ?? o.principal) : o.principal);
    inv = await reload();
  }
  if (o.upTo === "shortfall" || o.upTo === "funded") return inv;
  if (inv.status === "pending_approval") {
    if (o.upTo === "pending_approval") return inv;
    const request = await pendingRequest("investment", id);
    if (!request) throw new Error(`[demo-seed] ${inv.internalRef} is waiting for approval but has no pending request.`);
    stepClock(o.start, 11);
    await decide(ctx.checker, request.id);
    inv = await reload();
  }
  return inv;
}

/** Publishes the package's profit periods for the windows from `from` through `through`, each on the day after it ended; ones already there are left. */
export async function publishWindows(ctx: Ctx, pkg: Package, rate: string, from: Date, through: Date): Promise<number> {
  if (from.getTime() > through.getTime()) return 0;
  const { createPeriod, raisePeriod } = await import("../../src/returns/periods");
  const { accruePeriod } = await import("../../src/returns/accrual");
  let made = 0;
  for (const w of periodWindows(from, through)) {
    const there = await prisma.profitPeriod.findFirst({ where: { packageId: pkg.id, periodStart: w.start } });
    if (there) continue;
    moveClockTo(at(addDays(w.end, 1), 9));
    const { period } = await createPeriod(ctx.maker.id, { packageId: pkg.id, periodStart: iso(w.start), periodEnd: iso(w.end), rateAnnual: rate });
    const raised = await raisePeriod(ctx.maker, period.id, {});
    moveClockTo(at(addDays(w.end, 1), 10));
    await decide(ctx.checker, raised.approvalRequest.id);
    const outcome = await accruePeriod(period.id);
    if (outcome !== "accrued" && outcome !== "already_done") throw new Error(`[demo-seed] The ${iso(w.start)} to ${iso(w.end)} period of ${pkg.name} was published but accrual says "${outcome}".`);
    made += 1;
  }
  restoreClock();
  return made;
}

async function runMaturityPassFor(investmentId: string, when: Date): Promise<void> {
  const { runMaturityPass } = await import("../../src/maturity/job");
  moveClockTo(when);
  await runMaturityPass(new Date(), [investmentId]);
}

// ---------- the steps ----------

export type StageName = "projects" | "platinum" | "bronze" | "silver" | "agent" | "gold" | "pool" | "payouts" | "withdrawal" | "reinvestment" | "commission" | "agentnew" | "statements" | "ticket";
export const STAGE_ORDER: StageName[] = ["projects", "platinum", "bronze", "silver", "agent", "gold", "pool", "payouts", "withdrawal", "reinvestment", "commission", "agentnew", "statements", "ticket"];

const stageProjects = async (ctx: Ctx) => {
  const { createProject } = await import("../../src/categories/projects");
  const { createUpdate, publishUpdate } = await import("../../src/categories/projectUpdates");
  const actor = { actorId: ctx.checker.id, ip: null };
  for (const [categoryName, projects] of Object.entries(DEMO_PROJECTS)) {
    const category = await prisma.category.findFirst({ where: { name: { equals: categoryName, mode: "insensitive" } } });
    if (!category) throw new Error(`[demo-seed] The category "${categoryName}" does not exist.`);
    for (const [i, p] of projects.entries()) {
      const key = `project:${normName(categoryName)}:${i}`;
      let projectId = ctx.manifest.id(key);
      if (!projectId) {
        const made = await createProject(category.id, { name: p.name, descriptionHtml: `<p>${p.about}</p>`, city: p.city, country: p.country, status: "active", displayOrder: i, visible: true, startDate: null, media: [] }, actor);
        projectId = (made as { project: { id: string } }).project.id;
        ctx.manifest.setId(key, projectId);
      }
      const updateKey = `${key}:update`;
      if (!ctx.manifest.id(updateKey)) {
        const created = await createUpdate(category.id, projectId, { title: p.update.title, bodyHtml: `<p>${p.update.body}</p>`, images: [] }, actor);
        const updateId = (created as { update: { id: string } }).update.id;
        ctx.manifest.setId(updateKey, updateId);
        await publishUpdate(category.id, projectId, updateId, actor);
      }
      ctx.log(`  ${p.name}: ${categoryName}`);
    }
  }
};

const stagePlatinum = async (ctx: Ctx) => {
  const base = addDays(ctx.today, -400);
  const specs = [
    { key: "inv:plat_q", role: "plat_q", principal: "150000.00", frequency: "quarterly" as const, offset: 0 },
    { key: "inv:plat_h", role: "plat_h", principal: "120000.00", frequency: "half_yearly" as const, offset: 2 },
    { key: "inv:plat_y", role: "plat_y", principal: "100000.00", frequency: "yearly" as const, offset: 4 },
  ];
  for (const s of specs) {
    const person = assignPerson(ctx.manifest, s.role, ctx.investors, PERSON_ROLES);
    const inv = await driveInvestment(ctx, { key: s.key, person, pkg: ctx.pkg.platinum, principal: s.principal, frequency: s.frequency, start: addDays(base, s.offset), upTo: "active" });
    ctx.log(`  ${inv.internalRef}: ${s.frequency}, ${s.principal}, ${inv.status}`);
  }
  const made = await publishWindows(ctx, ctx.pkg.platinum, await rateFor(ctx.pkg.platinum.id), base, lastQuarterEnd(ctx.today));
  ctx.log(`  ${made} profit period(s) published for ${ctx.pkg.platinum.name}`);
};

const stageBronze = async (ctx: Ctx) => {
  const maturity = addDays(ctx.today, -10);
  const start = addYears(maturity, -1);
  const specs = [
    { key: "inv:bronze_withdraw", role: "bronze_withdraw", principal: "100000.00", frequency: "quarterly" as const },
    { key: "inv:bronze_reinvest", role: "bronze_reinvest", principal: "120000.00", frequency: "half_yearly" as const },
  ];
  const ids: string[] = [];
  for (const s of specs) {
    const person = assignPerson(ctx.manifest, s.role, ctx.investors, PERSON_ROLES);
    const inv = await driveInvestment(ctx, { key: s.key, person, pkg: ctx.pkg.bronze, principal: s.principal, frequency: s.frequency, start, upTo: "active" });
    ids.push(inv.id);
  }
  await publishWindows(ctx, ctx.pkg.bronze, await rateFor(ctx.pkg.bronze.id), start, addDays(maturity, -1));
  const { raiseSettlement } = await import("../../src/maturity/settlement");
  for (const id of ids) {
    await runMaturityPassFor(id, at(maturity, 12));
    if (await prisma.maturitySettlement.findFirst({ where: { investmentId: id, status: { in: ["pending_approval", "settled"] } } })) continue;
    moveClockTo(at(addDays(maturity, 1), 9));
    const raised = await raiseSettlement({ adminId: ctx.maker.id, roles: ctx.maker.roles }, id, {});
    moveClockTo(at(addDays(maturity, 1), 10));
    await decide(ctx.checker, raised.approvalRequestId);
  }
  restoreClock();
  for (const id of ids) {
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id } });
    ctx.log(`  ${inv.internalRef}: matured ${iso(inv.maturityDate!)}, ${inv.status}`);
  }
};

const stageSilver = async (ctx: Ctx) => {
  const start = addDays(ctx.today, -150);
  const person = assignPerson(ctx.manifest, "silver_exit", ctx.investors, PERSON_ROLES);
  const inv = await driveInvestment(ctx, { key: "inv:silver_exit", person, pkg: ctx.pkg.silver, principal: "80000.00", frequency: "half_yearly", start, upTo: "active" });
  const rate = await rateFor(ctx.pkg.silver.id);
  await publishWindows(ctx, ctx.pkg.silver, rate, start, lastQuarterEnd(ctx.today));
  const { requestEarlyExit, decideEarlyExit, raiseEarlyExitSettlement } = await import("../../src/maturity/earlyExit");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  restoreClock();
  let request = await prisma.earlyExitRequest.findFirst({ where: { investmentId: inv.id }, orderBy: { createdAt: "desc" } });
  if (!request) {
    await requestEarlyExit(person.userId, inv.id, { message: "I need to release this capital early for a family purchase. Please consider my request under Clause 12." });
    request = await prisma.earlyExitRequest.findFirstOrThrow({ where: { investmentId: inv.id } });
  }
  if (["requested", "under_review"].includes(request.status)) {
    await decideEarlyExit({ adminId: ctx.checker.id, roles: ctx.checker.roles }, request.id, { decision: "approve", noteToInvestor: "Approved. The cost of leaving early is set out in the settlement." });
  }
  const fresh = await prisma.earlyExitRequest.findUniqueOrThrow({ where: { id: request.id } });
  if (fresh.status === "approved" && !(await prisma.maturitySettlement.findFirst({ where: { earlyExitRequestId: request.id } }))) {
    const raised = await raiseEarlyExitSettlement({ adminId: ctx.maker.id, roles: ctx.maker.roles }, request.id, { deductions: [] });
    await decideApprovalRequest(ctx.checker.id, ctx.checker.roles, raised.approvalRequestId, "approved", { remarks: REMARKS });
  }
  // The exit takes effect today, so the days up to yesterday need their profit period before the settlement can complete itself.
  const effective = await prisma.investment.findUniqueOrThrow({ where: { id: inv.id } });
  if (effective.maturityDate && effective.maturityDate.getTime() <= ctx.today.getTime()) {
    await publishWindows(ctx, ctx.pkg.silver, rate, addDays(lastQuarterEnd(ctx.today), 1), addDays(effective.maturityDate, -1));
    const { finishEarlyExitSettlements } = await import("../../src/maturity/earlyExit");
    await finishEarlyExitSettlements();
  }
  const done = await prisma.investment.findUniqueOrThrow({ where: { id: inv.id } });
  ctx.log(`  ${done.internalRef}: early exit ${(await prisma.earlyExitRequest.findUniqueOrThrow({ where: { id: request.id } })).status}, investment ${done.status}`);
};

const stageAgent = async (ctx: Ctx) => {
  const specs = [
    { key: "inv:agent_paid", role: "agent_paid", principal: "300000.00", offset: -70 },
    { key: "inv:agent_accrued", role: "agent_accrued", principal: "260000.00", offset: -5 },
  ];
  for (const s of specs) {
    const person = assignPerson(ctx.manifest, s.role, ctx.agentInvestors, AGENT_PERSON_ROLES);
    const inv = await driveInvestment(ctx, { key: s.key, person, pkg: ctx.pkg.maf, principal: s.principal, frequency: "quarterly", tenure: 2, start: addDays(ctx.today, s.offset), upTo: "active" });
    ctx.log(`  ${inv.internalRef}: ${s.principal}, ${inv.status}, agent ${inv.agentId ? "linked" : "NOT linked"}`);
  }
  const first = await prisma.investment.findUniqueOrThrow({ where: { id: ctx.manifest.id("inv:agent_paid")! } });
  const made = await publishWindows(ctx, ctx.pkg.maf, await rateFor(ctx.pkg.maf.id, 2), first.startDate!, lastQuarterEnd(ctx.today));
  ctx.log(`  ${made} profit period(s) published for ${ctx.pkg.maf.name}`);
};

const stageGold = async (ctx: Ctx) => {
  const specs = [
    { key: "inv:gold_draft", role: "gold_draft", principal: "60000.00", upTo: "draft" as const },
    { key: "inv:gold_signed", role: "gold_signed", principal: "75000.00", upTo: "signed" as const },
    { key: "inv:gold_short", role: "gold_short", principal: "90000.00", upTo: "shortfall" as const, received: "60000.00" },
    { key: "inv:gold_pending", role: "gold_pending", principal: "110000.00", upTo: "pending_approval" as const },
  ];
  for (const s of specs) {
    const person = assignPerson(ctx.manifest, s.role, ctx.investors, PERSON_ROLES);
    const inv = await driveInvestment(ctx, { key: s.key, person, pkg: ctx.pkg.gold, principal: s.principal, frequency: "yearly", upTo: s.upTo, received: s.received });
    ctx.log(`  ${inv.internalRef}: ${s.principal}, ${inv.status}`);
  }
};

const stagePool = async (ctx: Ctx) => {
  const settings = await prisma.poolingSettings.findFirst({ where: { id: true } });
  if (!settings?.disclaimerHtml) throw new Error("[demo-seed] No pooling disclaimer is written yet. Write it in admin-web (or run the pool seed once) first.");
  const members = [
    { key: "inv:pool_1", role: "pool_1", principal: "20000.00" },
    { key: "inv:pool_2", role: "pool_2", principal: "20000.00" },
    { key: "inv:pool_3", role: "pool_3", principal: "15000.00" },
  ];
  const ids: string[] = [];
  for (const m of members) {
    const person = assignPerson(ctx.manifest, m.role, ctx.investors, PERSON_ROLES);
    const inv = await driveInvestment(ctx, { key: m.key, person, pkg: ctx.pkg.premium, principal: m.principal, frequency: "quarterly", upTo: "funded", pooling: { version: settings.version } });
    ids.push(inv.id);
  }
  const rows = await prisma.investment.findMany({ where: { id: { in: ids } }, select: { id: true, poolId: true } });
  if (!rows.some((r) => r.poolId)) {
    const { createPool } = await import("../../src/pools/service");
    await createPool({ actorId: ctx.maker.id, ip: null }, ctx.maker.roles, { investmentIds: ids });
  }
  const poolId = (await prisma.investment.findUniqueOrThrow({ where: { id: ids[0] } })).poolId;
  if (!poolId) throw new Error("[demo-seed] The pool was not made.");
  const request = await pendingRequest("investment_pool", poolId);
  if (request) await decide(ctx.checker, request.id);
  const states = await prisma.investment.findMany({ where: { id: { in: ids } }, select: { internalRef: true, status: true } });
  ctx.log(`  pool ${states.map((s) => `${s.internalRef} ${s.status}`).join(", ")}`);
};

/** Sends a payment exactly as the running sender would, then handles the settlement notice the sandbox never sends by itself. */
export async function sendAndSettle(paymentTransactionId: string): Promise<string> {
  // A payment kind's settlement registers itself when its module loads (the running server does this at start-up).
  await Promise.all([import("../../src/payouts/settlement"), import("../../src/withdrawals/settlement"), import("../../src/commissions/settlement"), import("../../src/refunds/service")]);
  const { sendOutboundPayment, handleTransferEvent } = await import("../../src/payments/outbound");
  let tx = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: paymentTransactionId } });
  if (tx.status === "pending") await sendOutboundPayment(tx.id);
  tx = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: paymentTransactionId } });
  if (tx.status === "submitted" && tx.airwallexRef && tx.requestId) {
    await handleTransferEvent("payout.transfer.paid", { id: tx.airwallexRef, request_id: tx.requestId, status: "PAID", transfer_amount: tx.amount.toFixed(2), transfer_currency: tx.currency });
  }
  return (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: paymentTransactionId } })).status;
}

const stagePayouts = async (ctx: Ctx) => {
  restoreClock();
  const { buildPayoutBatch } = await import("../../src/payouts/builder");
  const { raiseBatch } = await import("../../src/payouts/batches");
  const built = await buildPayoutBatch({ source: "manual", actorId: ctx.maker.id });
  ctx.log(`  built: ${JSON.stringify(built)}`);
  const draft = await prisma.payoutBatch.findFirst({ where: { status: "draft" } });
  if (draft) await raiseBatch({ id: ctx.maker.id, roles: ctx.maker.roles }, draft.id, { remarks: REMARKS });
  const waiting = await prisma.payoutBatch.findMany({ where: { status: "pending_approval" } });
  for (const b of waiting) if (b.approvalRequestId) await decide(ctx.checker, b.approvalRequestId);
  const lines = await prisma.payout.findMany({ where: { paymentTransactionId: { not: null }, status: { notIn: ["paid"] } }, select: { id: true, paymentTransactionId: true } });
  for (const line of lines) await sendAndSettle(line.paymentTransactionId!);
  const counts = await prisma.payout.groupBy({ by: ["status"], _count: { _all: true } });
  ctx.log(`  payout lines: ${counts.map((c) => `${c._count._all} ${c.status}`).join(", ")}`);
};

const stageWithdrawal = async (ctx: Ctx) => {
  restoreClock();
  const id = ctx.manifest.id("inv:bronze_withdraw");
  if (!id) throw new Error("[demo-seed] The Bronze investment to withdraw from has not been made (run the bronze step first).");
  const { raiseWithdrawal } = await import("../../src/withdrawals/service");
  let w = await prisma.withdrawal.findFirst({ where: { investmentId: id }, orderBy: { createdAt: "desc" } });
  if (!w) {
    const raised = await raiseWithdrawal({ adminId: ctx.maker.id, roles: ctx.maker.roles }, id, {});
    w = await prisma.withdrawal.findUniqueOrThrow({ where: { id: raised.withdrawal.id } });
  }
  if (w.status === "pending_approval" && w.approvalRequestId) await decide(ctx.checker, w.approvalRequestId);
  w = await prisma.withdrawal.findUniqueOrThrow({ where: { id: w.id } });
  if (w.paymentTransactionId) await sendAndSettle(w.paymentTransactionId);
  w = await prisma.withdrawal.findUniqueOrThrow({ where: { id: w.id } });
  ctx.log(`  withdrawal ${w.status}`);
};

const stageReinvestment = async (ctx: Ctx) => {
  restoreClock();
  const id = ctx.manifest.id("inv:bronze_reinvest");
  if (!id) throw new Error("[demo-seed] The Bronze investment to reinvest has not been made (run the bronze step first).");
  const person = assignPerson(ctx.manifest, "bronze_reinvest", ctx.investors, PERSON_ROLES);
  const { requestMaturityOption } = await import("../../src/maturity/service");
  const { confirmReinvestmentPlan, commitReinvestment, raiseReinvestmentActivation } = await import("../../src/maturity/reinvestment");
  let request = await prisma.maturityRequest.findFirst({ where: { investmentId: id }, orderBy: { createdAt: "desc" } });
  if (!request) {
    await requestMaturityOption(person.userId, id, { option: "reinvest", reinvest: { packageId: ctx.pkg.gold.id, payoutFrequency: "yearly" } });
    request = await prisma.maturityRequest.findFirstOrThrow({ where: { investmentId: id } });
  }
  if (request.status === "requested") {
    await confirmReinvestmentPlan({ adminId: ctx.checker.id, roles: ctx.checker.roles }, id, { packageId: ctx.pkg.gold.id, payoutFrequency: "yearly" });
    request = await prisma.maturityRequest.findUniqueOrThrow({ where: { id: request.id } });
  }
  if (request.status === "plan_confirmed") {
    await commitReinvestment(person.userId, request.id, { disclaimerAccepted: true, professionalDeclarationAccepted: true });
    request = await prisma.maturityRequest.findUniqueOrThrow({ where: { id: request.id } });
  }
  const newId = request.reinvestmentInvestmentId;
  if (newId) {
    ctx.manifest.setId("inv:reinvestment", newId);
    let next = await prisma.investment.findUniqueOrThrow({ where: { id: newId } });
    if (next.status === "draft") {
      const { getFundingInstructions } = await import("../../src/investments/service");
      await signAgreement(person.userId, newId, person.fullName);
      await getFundingInstructions(person.userId, newId).catch(() => undefined);
      next = await prisma.investment.findUniqueOrThrow({ where: { id: newId } });
    }
    if (!(await pendingRequest("investment", newId)) && next.status !== "active") {
      await raiseReinvestmentActivation({ adminId: ctx.maker.id, roles: ctx.maker.roles }, newId).catch((e: unknown) => ctx.log(`  (the reinvestment's activation was not raised: ${(e as Error).message})`));
    }
    const pending = await pendingRequest("investment", newId);
    if (pending) await decide(ctx.checker, pending.id);
    next = await prisma.investment.findUniqueOrThrow({ where: { id: newId } });
    ctx.log(`  reinvestment ${next.internalRef}: ${next.status}`);
  } else {
    ctx.log(`  reinvestment plan: ${request.status}`);
  }
};

const stageCommission = async (ctx: Ctx) => {
  restoreClock();
  // Once paid, never again: a later commission left accrued on purpose (see stageAgentNew) must stay accrued.
  if (ctx.manifest.done("stage:commission")) {
    ctx.log("  already paid; later commissions are left accrued");
    return;
  }
  const { buildCommissionBatch, raiseCommissionBatch } = await import("../../src/commissions/batches");
  const built = await buildCommissionBatch({ source: "manual", actorId: ctx.maker.id });
  ctx.log(`  built: ${JSON.stringify(built)}`);
  const draft = await prisma.commissionBatch.findFirst({ where: { status: "draft" } });
  if (draft) await raiseCommissionBatch({ id: ctx.maker.id, roles: ctx.maker.roles }, draft.id, { remarks: REMARKS });
  const waiting = await prisma.commissionBatch.findMany({ where: { status: "pending_approval" } });
  for (const b of waiting) if (b.approvalRequestId) await decide(ctx.checker, b.approvalRequestId);
  const payments = await prisma.commissionPayment.findMany({ where: { paymentTransactionId: { not: null }, status: { notIn: ["paid"] } }, select: { paymentTransactionId: true } });
  for (const p of payments) await sendAndSettle(p.paymentTransactionId!);
  const rows = await prisma.commission.groupBy({ by: ["status"], _count: { _all: true } });
  ctx.log(`  commissions: ${rows.map((r) => `${r._count._all} ${r.status}`).join(", ")}`);
};

/** Activated today, after the commission payment. The floor is per investor: 150,000 stays under it (no commission), 260,000 clears it (an accrued commission waiting for the next batch). */
const stageAgentNew = async (ctx: Ctx) => {
  restoreClock();
  for (const s of [
    { key: "inv:agent_new", role: "agent_new", principal: "150000.00", frequency: "half_yearly" as const, tenure: 3 },
    { key: "inv:agent_accrued_new", role: "agent_accrued_new", principal: "260000.00", frequency: "yearly" as const, tenure: 2 },
  ]) {
    const person = assignPerson(ctx.manifest, s.role, ctx.agentInvestors, AGENT_PERSON_ROLES);
    const inv = await driveInvestment(ctx, { key: s.key, person, pkg: ctx.pkg.maf, principal: s.principal, frequency: s.frequency, tenure: s.tenure, upTo: "active" });
    const commission = await prisma.commission.findUnique({ where: { investmentId: inv.id } });
    ctx.log(`  ${inv.internalRef}: ${s.principal}, ${inv.status}, commission ${commission?.status ?? "none (under the floor)"}`);
  }
};

const stageStatements = async (ctx: Ctx) => {
  restoreClock();
  const batches = await import("../../src/statements/batches");
  const { monthlyCandidates, parseMonth, previousMonth } = await import("../../src/statements/monthly");
  const { periodicCandidates, mondayOf, parseWeek } = await import("../../src/statements/periodic");
  const actor = { id: ctx.maker.id, roles: ctx.maker.roles };

  // A pending monthly batch built BEFORE the demo came from data the catalog reset removed: take it back and throw it away so it is built again.
  const demoStarted = new Date(ctx.manifest.snapshot().steps["stage:platinum"] ?? Date.now());
  const stale = await prisma.statementBatch.findMany({ where: { kind: "monthly", status: "pending_approval", createdAt: { lt: demoStarted } } });
  for (const b of stale) {
    await batches.reopenBatch(actor, b.id);
    await batches.discardBatch(actor, b.id);
    ctx.log(`  discarded ${b.reference}: it was built from data that no longer exists`);
  }

  const { seedStatementScenarios } = await import("./statementScenarios");
  const report = await seedStatementScenarios({ log: ctx.log });
  ctx.log(`  last month ${report.pending.month}: ${report.pending.outcome} (${report.pending.status ?? "-"}); ${report.approved.month}: ${report.approved.outcome} (${report.approved.status ?? "-"}); correction ${report.correction.outcome}`);

  /** The batch's one approval, decided by the checker, then every investor told. */
  const approveAndAnnounce = async (batchId: string) => {
    const request = await pendingRequest("statement_batch", batchId);
    if (!request) return;
    await decide(ctx.checker, request.id);
    await batches.announceBatch(batchId);
  };

  // Earlier months, approved: three more before the ones above.
  let month = previousMonth(parseMonth(report.approved.month).start);
  for (let i = 0; i < 3; i += 1, month = previousMonth(parseMonth(month).start)) {
    const live = await prisma.statementBatch.findFirst({ where: { kind: "monthly", periodStart: parseMonth(month).start, status: { not: "discarded" } } });
    const ids = await monthlyCandidates(parseMonth(month));
    if (live || ids.length === 0) continue;
    const batch = await batches.createMonthlyBatch(actor, month);
    for (const id of ids) await batches.generateItem(batch.id, id);
    await batches.finishBatch(batch.id, batches.SYSTEM_BATCH_ACTOR, "job");
    await approveAndAnnounce(batch.id);
    ctx.log(`  ${month}: ${ids.length} monthly statement(s), approved`);
  }

  // Quarterly and annual statements: every week in the last half year in which a window ended, approved.
  let periodic = 0;
  for (let w = 1; w <= 30; w += 1) {
    const start = addDays(mondayOf(ctx.today), -7 * w);
    const week = parseWeek(iso(start));
    const subjects = await periodicCandidates(week);
    if (subjects.length === 0) continue;
    if (await prisma.statementBatch.findFirst({ where: { kind: "periodic", periodStart: week.start, status: { not: "discarded" } } })) continue;
    const batch = await batches.createPeriodicBatch(actor, iso(start));
    for (const s of subjects) await batches.generateSubjectItem(batch.id, s);
    await batches.finishBatch(batch.id, batches.SYSTEM_BATCH_ACTOR, "job");
    await approveAndAnnounce(batch.id);
    periodic += subjects.length;
  }
  ctx.log(`  ${periodic} quarterly or annual statement(s), approved`);
};

const stageTicket = async (ctx: Ctx) => {
  restoreClock();
  const key = "ticket:payout_question";
  if (ctx.manifest.id(key)) return;
  const person = assignPerson(ctx.manifest, "plat_q", ctx.investors, PERSON_ROLES);
  const investmentId = ctx.manifest.id("inv:plat_q");
  const { createTicket } = await import("../../src/tickets/service");
  const made = await createTicket(
    { actorId: person.userId, ip: null },
    { issueType: "payout", subject: "When will my next payout arrive?", message: "I received my first payout. Could you tell me when the next one is due and which account it will go to?", investmentId, attachments: [] },
  );
  ctx.manifest.setId(key, (made as { ticket: { id: string } }).ticket.id);
  ctx.log("  an open ticket from a Platinum investor");
};

const STAGES: Record<StageName, (ctx: Ctx) => Promise<void>> = {
  projects: stageProjects,
  platinum: stagePlatinum,
  bronze: stageBronze,
  silver: stageSilver,
  agent: stageAgent,
  gold: stageGold,
  pool: stagePool,
  payouts: stagePayouts,
  withdrawal: stageWithdrawal,
  reinvestment: stageReinvestment,
  commission: stageCommission,
  agentnew: stageAgentNew,
  statements: stageStatements,
  ticket: stageTicket,
};

export interface DemoSeedOptions {
  manifest: ManifestStore;
  only?: StageName[];
  today?: Date;
  makerEmail?: string;
  checkerEmail?: string;
  checker2Email?: string;
  log?: (line: string) => void;
}

export async function loadRealPackages(): Promise<Record<PackageKey, Package>> {
  const all = await prisma.package.findMany();
  const out = {} as Record<PackageKey, Package>;
  for (const [key, name] of Object.entries(PACKAGE_NAMES) as [PackageKey, string][]) {
    const hit = all.filter((p) => normName(p.name) === normName(name) && p.status === "published");
    if (hit.length !== 1) throw new Error(`[demo-seed] Expected exactly one published package named "${name}", found ${hit.length}. Run the catalog reset first.`);
    out[key] = hit[0];
  }
  return out;
}

export async function seedRealDemo(options: DemoSeedOptions): Promise<void> {
  const log = options.log ?? (() => undefined);
  const today = utcMidnight(options.today ?? new Date());
  if (!(await prisma.esignTemplate.findFirst({ where: { status: "active" }, select: { id: true } }))) {
    throw new Error("[demo-seed] There is no active agreement template to sign. Set it up first (npm run dev:esign-template).");
  }
  const ctx: Ctx = {
    today,
    maker: await loadActor(options.makerEmail ?? MATURITY_SEED_MAKER_EMAIL, "finance_admin"),
    checker: await loadActor(options.checkerEmail ?? MATURITY_SEED_CHECKER_EMAIL, "admin"),
    checker2: await loadActor(options.checker2Email ?? "seed-admin-2@example.local", "admin"),
    manifest: options.manifest,
    pkg: await loadRealPackages(),
    investors: await eligibleInvestors(false),
    agentInvestors: await eligibleInvestors(true),
    log,
  };
  const wanted = options.only ?? STAGE_ORDER;
  try {
    for (const name of STAGE_ORDER.filter((s) => wanted.includes(s))) {
      // A plain rerun skips what finished; naming steps with `only` runs them again (every step looks at the database first).
      if (!options.only && ctx.manifest.done(`stage:${name}`)) {
        log(`${name}: already done`);
        continue;
      }
      log(`${name}:`);
      await STAGES[name](ctx);
      ctx.manifest.markDone(`stage:${name}`);
    }
  } finally {
    restoreClock();
  }
}
