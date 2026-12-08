import { prisma } from "../../src/lib/prisma";
import { assertLocalDatabaseUrl } from "./localDbGuard";
import { loadActor, MATURITY_SEED_CHECKER_EMAIL, MATURITY_SEED_MAKER_EMAIL, type Actor } from "./maturityScenarios";
import { announceBatch, createCorrectionBatch, createMonthlyBatch, finishBatch, generateItem, SYSTEM_BATCH_ACTOR, type BatchActor } from "../../src/statements/batches";
import { monthlyCandidates, parseMonth, previousMonth } from "../../src/statements/monthly";
import { decideApprovalRequest } from "../../src/approvals/service";
import { REPORT_KINDS, canReadKind } from "../../src/reports/kinds";
import { REPORT_REQUESTS_PER_HOUR } from "../../src/config/constants";
import { generateReport, requestReport } from "../../src/reports/service";

/**
 * Dev only: puts monthly statements and reports in the development database for admin-web and investor-web to be looked at, through the REAL services.
 * Re-runnable: whatever is already there is reported and left alone.
 *
 *   - LAST month's batch for the seeded investors (seed-*@example.local and *@example.test, only those with something to report that month),
 *     left `pending_approval` for an admin to approve or reject
 *   - ONE earlier month (the most recent before last month in which a seeded investor has something to report) with a batch already approved and
 *     announced, and ONE of its statements corrected: the corrected batch is approved too, so the investor sees "Monthly Statement (Corrected)" in
 *     place of the original and the admin sees both
 *   - one report of each kind, asked for on demand for last month and generated: each by a seed admin who may read that kind (the finance admin, the
 *     admin, the compliance admin), no one asking for more than the hourly limit
 *
 * Statements are made only for the seeded investors, not everyone in the database, so the batch is not what the real monthly job would build.
 * Needs the dev seed accounts (npm run dev:seed-test-accounts) and at least one investment that was running last month (the maturity, agent and pool
 * seeds give some). Prints no secret.
 */

export const STATEMENT_SEED_LOOKBACK_MONTHS = 6;
export const STATEMENT_SEED_CORRECTION_REASON = "Dev seed: a corrected statement to look at.";

export function assertStatementSeedAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string }): void {
  if ((env.NODE_ENV ?? "") !== "development") {
    throw new Error(`[statement-seed] Refusing to run unless NODE_ENV is exactly "development" (it is "${env.NODE_ENV ?? ""}"). The statement seed is for local development only.`);
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
}

export const isSeedEmail = (email: string) => /^seed-[a-z-]+@example\.local$/.test(email) || /@example\.test$/.test(email);

export const STATEMENT_SEED_COMPLIANCE_EMAIL = "seed-compliance-admin@example.local";

export interface StatementSeedOptions {
  makerEmail?: string;
  checkerEmail?: string;
  /** Asks for the KYC/KYB compliance report (the only kind the finance admin and the admin may not read). */
  complianceEmail?: string;
  /** Which investors' emails are the seeded ones. */
  isSeedInvestor?: (email: string) => boolean;
  now?: Date;
  log?: (line: string) => void;
}

export interface BatchReport {
  month: string;
  reference: string | null;
  outcome: "built" | "already_exists" | "nothing_to_report";
  status: string | null;
  statements: number;
  note?: string;
}

export interface StatementSeedReport {
  pending: BatchReport;
  approved: BatchReport;
  correction: { outcome: "corrected" | "already_exists" | "skipped"; reference: string | null; status: string | null; note?: string };
  reports: { kind: string; outcome: "generated" | "already_exists" | "failed"; reference: string; status: string }[];
}

async function seededCandidates(month: string, isSeed: (email: string) => boolean): Promise<string[]> {
  const ids = await monthlyCandidates(parseMonth(month));
  if (ids.length === 0) return [];
  const profiles = await prisma.investorProfile.findMany({ where: { id: { in: ids } }, select: { id: true, user: { select: { email: true } } } });
  return profiles.filter((p) => isSeed(p.user.email)).map((p) => p.id).sort();
}

const liveMonthly = (month: string) =>
  prisma.statementBatch.findFirst({ where: { periodStart: parseMonth(month).start, kind: "monthly", status: { not: "discarded" } }, include: { _count: { select: { items: { where: { status: "generated" } } } } } });

async function approve(batchId: string, checker: Actor, remarks: string) {
  const request = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "statement_batch", entityId: batchId, status: "pending" } });
  await decideApprovalRequest(checker.id, checker.roles, request.id, "approved", { remarks });
  await announceBatch(batchId);
}

async function buildBatch(maker: BatchActor, month: string, investorIds: string[]) {
  const batch = await createMonthlyBatch(maker, month);
  for (const investorId of investorIds) await generateItem(batch.id, investorId);
  await finishBatch(batch.id, SYSTEM_BATCH_ACTOR, "job");
  return prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } });
}

async function ensureMonth(month: string, ids: string[], maker: BatchActor, checker: Actor | null, log: (l: string) => void): Promise<BatchReport> {
  const existing = await liveMonthly(month);
  if (existing) return { month, reference: existing.reference, outcome: "already_exists", status: existing.status, statements: existing._count.items };
  if (ids.length === 0) return { month, reference: null, outcome: "nothing_to_report", status: null, statements: 0, note: "no seeded investor has anything to report in that month" };
  log(`Building the ${month} statements for ${ids.length} seeded investor${ids.length === 1 ? "" : "s"}...`);
  let batch = await buildBatch(maker, month, ids);
  if (batch.status === "pending_approval" && checker) {
    await approve(batch.id, checker, "Dev statement seed.");
    batch = await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } });
  }
  const statements = await prisma.statementBatchItem.count({ where: { batchId: batch.id, status: "generated" } });
  return { month, reference: batch.reference, outcome: "built", status: batch.status, statements, note: batch.status === "rejected" ? "no statement could be prepared" : undefined };
}

async function ensureCorrection(approvedMonth: string, maker: BatchActor, checker: Actor): Promise<StatementSeedReport["correction"]> {
  const batch = await liveMonthly(approvedMonth);
  if (!batch || batch.status !== "approved") return { outcome: "skipped", reference: null, status: null, note: "there is no approved batch to correct" };
  const statements = await prisma.statement.findMany({ where: { batchId: batch.id, kind: "monthly" }, include: { correctedBy: { select: { batch: { select: { reference: true, status: true } } } } }, orderBy: { id: "asc" } });
  const already = statements.find((s) => s.correctedBy.length > 0);
  if (already) {
    const c = already.correctedBy[0].batch;
    return { outcome: "already_exists", reference: c?.reference ?? null, status: c?.status ?? null };
  }
  const target = statements[0];
  if (!target) return { outcome: "skipped", reference: null, status: null, note: "the approved batch holds no statement" };
  const correction = await createCorrectionBatch(maker, [{ statementId: target.id, reason: STATEMENT_SEED_CORRECTION_REASON }]);
  if (correction.status === "pending_approval") await approve(correction.id, checker, "Dev statement seed.");
  const done = await prisma.statementBatch.findUniqueOrThrow({ where: { id: correction.id } });
  return { outcome: "corrected", reference: done.reference, status: done.status };
}

async function ensureReports(actors: Actor[], month: string, log: (l: string) => void): Promise<StatementSeedReport["reports"]> {
  const period = parseMonth(month);
  const out: StatementSeedReport["reports"] = [];
  const asked = new Map<string, number>();
  for (const def of REPORT_KINDS) {
    const existing = await prisma.report.findFirst({ where: { kind: def.kind, source: "on_demand", requestedBy: { in: actors.map((a) => a.id) }, periodEnd: period.end, status: "ready" } });
    if (existing) {
      out.push({ kind: def.kind, outcome: "already_exists", reference: existing.reference, status: existing.status });
      continue;
    }
    const maker = actors.find((a) => canReadKind(def, a.roles) && (asked.get(a.id) ?? 0) < REPORT_REQUESTS_PER_HOUR);
    if (!maker) throw new Error(`No seed admin may ask for the ${def.kind} report (or every one has reached the hourly limit).`);
    asked.set(maker.id, (asked.get(maker.id) ?? 0) + 1);
    log(`Generating the ${def.kind} report for ${month}...`);
    const requested = await requestReport({ id: maker.id, roles: maker.roles }, { kind: def.kind, month });
    const reportId = requested.report.id;
    await generateReport(reportId);
    // The running backend's worker may have claimed it first: wait for whoever did.
    let row = await prisma.report.findUniqueOrThrow({ where: { id: reportId } });
    for (let i = 0; i < 60 && (row.status === "queued" || row.status === "running"); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      row = await prisma.report.findUniqueOrThrow({ where: { id: reportId } });
    }
    out.push({ kind: def.kind, outcome: row.status === "ready" ? "generated" : "failed", reference: row.reference, status: row.status });
  }
  return out;
}

export async function seedStatementScenarios(options: StatementSeedOptions = {}): Promise<StatementSeedReport> {
  const log = options.log ?? (() => undefined);
  const isSeed = options.isSeedInvestor ?? isSeedEmail;
  const now = options.now ?? new Date();
  const makerActor = await loadActor(options.makerEmail ?? MATURITY_SEED_MAKER_EMAIL, "finance_admin");
  const checker = await loadActor(options.checkerEmail ?? MATURITY_SEED_CHECKER_EMAIL, "admin");
  const maker: BatchActor = { id: makerActor.id, roles: makerActor.roles };

  const lastMonth = previousMonth(now);
  const pending = await ensureMonth(lastMonth, await seededCandidates(lastMonth, isSeed), maker, null, log);

  // The approved batch: the most recent earlier month that already has one, else the most recent that has something to report.
  let approvedMonth: string | null = null;
  let cursor = lastMonth;
  for (let i = 0; i < STATEMENT_SEED_LOOKBACK_MONTHS && !approvedMonth; i++) {
    cursor = previousMonth(parseMonth(cursor).start);
    const existing = await liveMonthly(cursor);
    if (existing ? existing.status === "approved" : (await seededCandidates(cursor, isSeed)).length > 0) approvedMonth = cursor;
  }
  const approvedReport: BatchReport = approvedMonth
    ? await ensureMonth(approvedMonth, await seededCandidates(approvedMonth, isSeed), maker, checker, log)
    : { month: cursor, reference: null, outcome: "nothing_to_report", status: null, statements: 0, note: `no seeded investor has anything to report in the ${STATEMENT_SEED_LOOKBACK_MONTHS} months before last month` };
  const correction = approvedMonth ? await ensureCorrection(approvedMonth, maker, checker) : { outcome: "skipped" as const, reference: null, status: null, note: "there is no approved batch to correct" };

  const compliance = await loadActor(options.complianceEmail ?? STATEMENT_SEED_COMPLIANCE_EMAIL, "compliance_admin");
  const reports = await ensureReports([makerActor, checker, compliance], lastMonth, log);
  return { pending, approved: approvedReport, correction, reports };
}
