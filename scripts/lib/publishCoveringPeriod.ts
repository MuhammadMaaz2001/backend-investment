import type { Prisma } from "../../src/generated/prisma/client";

/**
 * The testable core of `npm run dev:build-payout-batch -- --publish-covering-period ...` (dev only; the guard is
 * `assertPayoutBuildAsOfAllowed`, called by the command line before anything here runs).
 *
 * Why it exists: a profit period can only be raised after its end date, so with real dates nothing in the dev
 * database ever becomes payable. This runs the REAL `createPeriod` -> `raisePeriod` -> `decideApprovalRequest` ->
 * `accruePeriod` -> `buildPayoutBatch`, with two different admins (maker != checker is exercised, not bypassed),
 * while one function, `returns/periodCommon.todayUtc`, answers with the as-of day. That override lives only in
 * this process and is put back afterwards; no production file changes and no API takes a date. Timestamps written
 * stay real. A period belongs to a PACKAGE: it accrues every investment of the package active in it, so the plan
 * lists them all, and the real run refuses unless exactly the one investment asked for would get a payout line.
 */

export interface CoveringArgs {
  investmentRef: string;
  rate: string;
  asOf: Date;
  dryRun: boolean;
  makerEmail: string;
  checkerEmail: string;
}

export const DEFAULT_MAKER_EMAIL = "seed-finance-admin@example.local";
export const DEFAULT_CHECKER_EMAIL = "seed-admin@example.local";

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
  return value;
}

export function parseCoveringArgs(argv: string[], parseAsOf: (argv: string[]) => Date): CoveringArgs {
  const investmentRef = flag(argv, "--investment");
  if (!investmentRef || !/^BX-\d+$/.test(investmentRef)) throw new Error("--investment BX-###### is required (the one investment that should get a payout line).");
  const rate = flag(argv, "--rate");
  if (!rate || !/^-?\d{1,3}(\.\d{1,4})?$/.test(rate)) throw new Error("--rate is required: the ANNUAL profit rate in percent, such as 28.");
  return {
    investmentRef,
    rate,
    asOf: parseAsOf(argv),
    dryRun: argv.includes("--dry-run"),
    makerEmail: flag(argv, "--maker") ?? DEFAULT_MAKER_EMAIL,
    checkerEmail: flag(argv, "--checker") ?? DEFAULT_CHECKER_EMAIL,
  };
}

/** Makes `returns/periodCommon.todayUtc` answer `day` until the returned function is called. */
export async function overrideTodayUtc(day: Date): Promise<() => void> {
  const common = (await import("../../src/returns/periodCommon")) as Record<string, unknown>;
  const original = Object.getOwnPropertyDescriptor(common, "todayUtc");
  if (!original) throw new Error("returns/periodCommon no longer exports todayUtc, so the clock cannot be set for this run.");
  const fixed = new Date(day.getTime());
  Object.defineProperty(common, "todayUtc", { configurable: true, enumerable: true, writable: true, value: () => new Date(fixed.getTime()) });
  return () => Object.defineProperty(common, "todayUtc", original);
}

interface Actor {
  id: string;
  email: string;
  roles: string[];
}

async function loadActor(email: string): Promise<Actor> {
  const { prisma } = await import("../../src/lib/prisma");
  const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() }, select: { id: true, email: true, status: true, userRoles: { select: { roleKey: true } } } });
  if (!user) throw new Error(`No account ${email} exists. Create the dev seed accounts first (npm run dev:seed-test-accounts).`);
  if (user.status !== "active") throw new Error(`${email} is not active.`);
  return { id: user.id, email: user.email, roles: user.userRoles.map((r) => r.roleKey) };
}

export interface PlanLine {
  internalRef: string;
  investor: string;
  newCredit: string | null;
  outcome: string | null;
  advanceAdded: string | null;
  plan: string;
  gross: string | null;
  hold: string | null;
}

export interface CoveringPlan {
  packageId: string;
  packageName: string;
  periodStart: string;
  periodEnd: string;
  rate: string;
  investorSharePct: string;
  maker: Actor;
  checker: Actor;
  earlierPeriods: { start: string; end: string; status: string }[];
  rows: PlanLine[];
  /** Refs that would get a payout line (not held, not below the minimum). */
  wouldGetLine: string[];
  problems: string[];
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Reads only. Works out the window, the preview and, per active investment, what the build would do. */
export async function planCoveringPeriod(args: CoveringArgs): Promise<CoveringPlan> {
  const { Prisma: P } = await import("../../src/generated/prisma/client");
  const { prisma } = await import("../../src/lib/prisma");
  const { computePreview } = await import("../../src/returns/preview");
  const { planPayout, nextCadenceEndOnOrAfter, addDays, startOfUtcDay } = await import("../../src/payouts/cadence");
  const { evaluateLineHold } = await import("../../src/payouts/holds");
  const { getPayoutSettings } = await import("../../src/payouts/settings");

  const maker = await loadActor(args.makerEmail);
  const checker = await loadActor(args.checkerEmail);
  const problems: string[] = [];
  if (maker.id === checker.id) problems.push("The maker and the checker are the same person.");

  const target = await prisma.investment.findFirst({ where: { internalRef: args.investmentRef }, include: { package: true } });
  if (!target) throw new Error(`No investment ${args.investmentRef}.`);
  if (target.status !== "active" || !target.startDate || !target.maturityDate || !target.payoutFrequency) throw new Error(`${args.investmentRef} is not an active investment with a payout frequency.`);

  const live = await prisma.profitPeriod.findMany({ where: { packageId: target.packageId, status: { in: ["draft", "pending_approval", "published"] } }, orderBy: { periodStart: "asc" } });
  const unfinished = live.filter((p) => p.status !== "published" || !p.accrualCompletedAt);
  for (const p of unfinished) problems.push(`The package has a ${p.status} period (${iso(p.periodStart)} to ${iso(p.periodEnd)}) that is not published and fully applied.`);

  const lastEnd = live.length > 0 ? live[live.length - 1].periodEnd : null;
  const startsFrom = startOfUtcDay(target.startDate);
  const periodStart = lastEnd && lastEnd.getTime() >= startsFrom.getTime() - 86_400_000 ? addDays(lastEnd, 1) : startsFrom;
  const periodEnd = nextCadenceEndOnOrAfter(target.payoutFrequency, periodStart);
  if (periodEnd.getTime() >= args.asOf.getTime()) problems.push(`The period would end on ${iso(periodEnd)}, which is not before the as-of day ${iso(args.asOf)}.`);

  const inputs = {
    id: "00000000-0000-0000-0000-000000000000",
    packageId: target.packageId,
    periodStart,
    periodEnd,
    rateAnnual: new P.Decimal(args.rate),
    investorSharePct: target.package.defaultInvestorSharePct,
  };
  const preview = await computePreview(prisma, inputs);
  if (preview.unresolved.length > 0) problems.push(`${preview.unresolved.length} investment(s) have no ROI range on record.`);
  const previewByRef = new Map(preview.rows.map((r) => [r.internalRef, r]));

  // What each active investment's build would do once this period exists: its real unpaid, applied distributions plus the new one.
  const candidates = await prisma.investment.findMany({
    where: { status: { in: ["active", "matured"] }, payoutFrequency: { not: null }, startDate: { not: null }, maturityDate: { not: null } },
    include: { investor: { select: { fullName: true } } },
    orderBy: { internalRef: "asc" },
  });
  const existing = await prisma.distribution.findMany({
    where: { investmentId: { in: candidates.map((c) => c.id) }, status: "accrued", payoutId: null, profitPeriod: { status: "published", accrualCompletedAt: { not: null } } },
    include: { profitPeriod: { select: { periodStart: true, periodEnd: true } } },
  });
  const settings = await getPayoutSettings();
  const rows: PlanLine[] = [];
  const wouldGetLine: string[] = [];
  for (const c of candidates) {
    const mine = existing.filter((d) => d.investmentId === c.id);
    const fresh = previewByRef.get(c.internalRef) ?? null;
    const spans = mine.map((d) => ({ start: d.profitPeriod.periodStart, end: d.profitPeriod.periodEnd }));
    if (fresh) spans.push({ start: periodStart, end: periodEnd });
    const plan = planPayout({ frequency: c.payoutFrequency!, status: c.status as "active" | "matured", startDate: c.startDate!, maturityDate: c.maturityDate!, today: args.asOf, paidThrough: null, spans });
    let gross: Prisma.Decimal | null = null;
    let hold: string | null = null;
    let text: string = plan.kind;
    if (plan.kind === "line") {
      const limit = plan.periodEndLimit;
      const own = mine.filter((d) => limit === null || d.profitPeriod.periodEnd.getTime() <= limit.getTime());
      gross = own.reduce((t, d) => t.plus(d.creditedAmount), new P.Decimal(0));
      let cap = own.reduce((t, d) => t.plus(d.capAmount), new P.Decimal(0));
      if (fresh && (limit === null || periodEnd.getTime() <= limit.getTime())) {
        gross = gross.plus(fresh.creditedAmount);
        cap = cap.plus(fresh.capAmount);
      }
      text = `line ${iso(plan.coveredFrom)}..${iso(plan.coveredThrough)}${plan.isFinal ? " (final)" : ""}`;
      hold = (await evaluateLineHold(prisma as unknown as Prisma.TransactionClient, { investmentId: c.id, grossAmount: gross, capTotal: cap })).reason;
      if (gross.lt(settings.minimumPayout) && !plan.isFinal) text += " - below the minimum, nothing built";
      else wouldGetLine.push(c.internalRef);
    } else if (plan.kind === "waiting_for_period") {
      text = `waiting for a profit period (first uncovered day ${iso(plan.firstUncoveredDay)})`;
    }
    rows.push({
      internalRef: c.internalRef,
      investor: c.investor.fullName,
      newCredit: fresh?.creditedAmount ?? null,
      outcome: fresh?.outcome ?? null,
      advanceAdded: fresh?.advanceAdded ?? null,
      plan: text,
      gross: gross ? gross.toFixed(2) : null,
      hold,
    });
  }
  if (!wouldGetLine.includes(args.investmentRef)) problems.push(`${args.investmentRef} would not get a payout line from this period.`);
  const others = wouldGetLine.filter((r) => r !== args.investmentRef);
  if (others.length > 0) problems.push(`Other investments would also get a payout line: ${others.join(", ")}.`);
  if (rows.find((r) => r.internalRef === args.investmentRef)?.hold) problems.push(`${args.investmentRef}'s line would be held (${rows.find((r) => r.internalRef === args.investmentRef)!.hold}).`);

  return {
    packageId: target.packageId,
    packageName: target.package.name,
    periodStart: iso(periodStart),
    periodEnd: iso(periodEnd),
    rate: args.rate,
    investorSharePct: target.package.defaultInvestorSharePct.toFixed(2),
    maker,
    checker,
    earlierPeriods: live.map((p) => ({ start: iso(p.periodStart), end: iso(p.periodEnd), status: p.status })),
    rows,
    wouldGetLine,
    problems,
  };
}

export interface CoveringResult {
  periodId: string;
  approvalRequestId: string;
  accrual: string;
  batchId: string | null;
  batchReference: string | null;
  lines: { id: string; internalRef: string; status: string; heldReason: string | null; netAmount: string }[];
}

/** Writes. Refuses unless the plan has no problems. The clock override is always put back. */
export async function publishCoveringPeriodAndBuild(args: CoveringArgs, plan: CoveringPlan): Promise<CoveringResult> {
  if (plan.problems.length > 0) throw new Error(`Refusing to write anything: ${plan.problems.join(" ")}`);
  const { prisma } = await import("../../src/lib/prisma");
  const { createPeriod, raisePeriod, deletePeriod } = await import("../../src/returns/periods");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  const { accruePeriod } = await import("../../src/returns/accrual");
  const { buildPayoutBatch } = await import("../../src/payouts/builder");

  const restore = await overrideTodayUtc(args.asOf);
  try {
    const { period } = await createPeriod(plan.maker.id, { packageId: plan.packageId, periodStart: plan.periodStart, periodEnd: plan.periodEnd, rateAnnual: plan.rate });
    let requestId: string;
    try {
      const raised = await raisePeriod({ id: plan.maker.id, roles: plan.maker.roles }, period.id, {});
      requestId = raised.approvalRequest.id;
    } catch (err) {
      await deletePeriod(plan.maker.id, period.id).catch(() => undefined); // only the draft this run just made
      throw err;
    }
    await decideApprovalRequest(plan.checker.id, plan.checker.roles, requestId, "approved", { remarks: "Dev test: covering period for the payout end-to-end run." });
    const accrual = await accruePeriod(period.id);
    if (accrual !== "accrued" && accrual !== "already_done") throw new Error(`The period was published but accrual says "${accrual}". Re-run the accrual (the dev server's sweep also does) before building.`);

    const built = await buildPayoutBatch({ source: "manual", actorId: null, today: args.asOf });
    const lines = built.batchId
      ? await prisma.payout.findMany({ where: { batchId: built.batchId }, select: { id: true, status: true, heldReason: true, netAmount: true, investment: { select: { internalRef: true } } }, orderBy: { id: "asc" } })
      : [];
    return {
      periodId: period.id,
      approvalRequestId: requestId,
      accrual,
      batchId: built.batchId,
      batchReference: built.batchReference,
      lines: lines.map((l) => ({ id: l.id, internalRef: l.investment.internalRef, status: l.status, heldReason: l.heldReason, netAmount: l.netAmount.toFixed(2) })),
    };
  } finally {
    restore();
  }
}

/** Closes the connections the services opened lazily, so the command exits by itself. */
export async function closeConnections(): Promise<void> {
  const { closeProfitAccrualQueue } = await import("../../src/jobs/profitAccrual");
  const { closeNotificationQueue } = await import("../../src/jobs/notificationQueue");
  const { closeRedis } = await import("../../src/lib/redis");
  const { prisma } = await import("../../src/lib/prisma");
  await closeProfitAccrualQueue();
  await closeNotificationQueue();
  await closeRedis();
  await prisma.$disconnect();
}
