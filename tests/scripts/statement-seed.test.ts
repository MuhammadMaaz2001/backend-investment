import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { createAdmin } from "../factories/users";
import { activeInvestor, monthlyDocsOf } from "../factories/statements";
import { previousMonth } from "../../src/statements/monthly";
import { REPORT_KINDS } from "../../src/reports/kinds";
import { assertStatementSeedAllowed, isSeedEmail, seedStatementScenarios } from "../../scripts/lib/statementScenarios";

// The dev statement seed, run for real against the test database: last month's batch left pending, an earlier month's approved with one corrected
// statement, one of each report; a second run builds nothing.

const MAKER_EMAIL = "seed-finance@test.example.local";
const CHECKER_EMAIL = "seed-admin@test.example.local";
const COMPLIANCE_EMAIL = "seed-compliance@test.example.local";
const options = { makerEmail: MAKER_EMAIL, checkerEmail: CHECKER_EMAIL, complianceEmail: COMPLIANCE_EMAIL, isSeedInvestor: () => true };

/** Dates the investor's deposit and activation, and the investment's start, three months back, so past months have something to report. */
async function moveBackThreeMonths(investmentId: string) {
  const now = new Date();
  const then = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 10, 12));
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.$executeRaw`UPDATE ledger_transactions SET transaction_date = ${then} WHERE source_type = 'investment' AND source_id = ${investmentId}::uuid`;
    await tx.$executeRaw`UPDATE investments SET start_date = ${then}::date WHERE id = ${investmentId}::uuid`;
  });
}

describe("the guard", () => {
  const dev = "postgresql://u:p@localhost:5432/bricketx_portal_dev";
  it("runs only with NODE_ENV exactly development and against the local dev database", () => {
    expect(() => assertStatementSeedAllowed({ NODE_ENV: "development", DATABASE_URL: dev })).not.toThrow();
    for (const NODE_ENV of ["production", "test", "", undefined]) expect(() => assertStatementSeedAllowed({ NODE_ENV, DATABASE_URL: dev })).toThrow(/NODE_ENV is exactly "development"/);
    expect(() => assertStatementSeedAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_test" })).toThrow(/Refusing to run against database/);
  });

  it("knows which investors are seeded", () => {
    expect(isSeedEmail("seed-investor@example.local")).toBe(true);
    expect(isSeedEmail("pool-seed-1@example.test")).toBe(true);
    expect(isSeedEmail("someone@example.com")).toBe(false);
  });
});

describe("the statement seed", () => {
  it("leaves last month pending, publishes an earlier month with one corrected statement, makes one report of every kind, and builds nothing the second time", async () => {
    await createAdmin({ email: MAKER_EMAIL, roles: ["finance_admin"] });
    await createAdmin({ email: CHECKER_EMAIL, roles: ["admin"] });
    await createAdmin({ email: COMPLIANCE_EMAIL, roles: ["compliance_admin"] });
    const a = await activeInvestor({ principal: "100000.00" });
    await moveBackThreeMonths(a.investment.id);

    const first = await seedStatementScenarios(options);
    expect(first.pending).toMatchObject({ month: previousMonth(new Date()), outcome: "built", status: "pending_approval", statements: 1 });
    expect(first.approved).toMatchObject({ outcome: "built", status: "approved", statements: 1 });
    expect(first.correction).toMatchObject({ outcome: "corrected", status: "approved" });
    expect(first.reports.map((r) => r.kind).sort()).toEqual(REPORT_KINDS.map((k) => k.kind).sort());
    for (const r of first.reports) expect(r).toMatchObject({ outcome: "generated", status: "ready" });

    // The investor sees only the approved month, in its corrected form; last month is not visible yet.
    const docs = await monthlyDocsOf(a.user.id);
    expect(docs).toHaveLength(1);
    expect(docs[0].title.toLowerCase()).toContain("(corrected)");
    expect(await prisma.statementBatch.count({ where: { kind: "monthly", status: "pending_approval" } })).toBe(1);

    const batches = await prisma.statementBatch.count();
    const reports = await prisma.report.count();
    const second = await seedStatementScenarios(options);
    expect(second.pending.outcome).toBe("already_exists");
    expect(second.approved.outcome).toBe("already_exists");
    expect(second.correction.outcome).toBe("already_exists");
    for (const r of second.reports) expect(r.outcome).toBe("already_exists");
    expect(await prisma.statementBatch.count()).toBe(batches);
    expect(await prisma.report.count()).toBe(reports);
  }, 60_000);

  it("reports honestly when no seeded investor has anything to report, and builds nothing", async () => {
    await createAdmin({ email: MAKER_EMAIL, roles: ["finance_admin"] });
    await createAdmin({ email: CHECKER_EMAIL, roles: ["admin"] });
    await createAdmin({ email: COMPLIANCE_EMAIL, roles: ["compliance_admin"] });
    const r = await seedStatementScenarios({ ...options, isSeedInvestor: () => false });
    expect(r.pending.outcome).toBe("nothing_to_report");
    expect(r.approved.outcome).toBe("nothing_to_report");
    expect(r.correction.outcome).toBe("skipped");
    expect(await prisma.statementBatch.count()).toBe(0);
  });
});
