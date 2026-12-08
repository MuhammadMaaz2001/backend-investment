import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { s3 } from "../../src/lib/s3";
import { putObject } from "../../src/lib/s3";
import * as esignAdmin from "../../src/esign/adminService";
import { publishTestTemplate } from "../factories/esign";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import { computeAum } from "../../src/dashboard/aum";
import { checkReturnBalances } from "../../src/returns/reads";
import { expectLedgerConsistent } from "../helpers/ledger";
import { authHeaderFor } from "../helpers/auth";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createSpv } from "../factories/catalog";
import { createValidatedAccount } from "../factories/bank";
import { createActiveFor, createReturnsPackage } from "../factories/returns";
import { AGREEMENT_FIELDS, positionFor } from "../../scripts/lib/agreementTemplateFields";
import { assertMaturitySeedAllowed, periodWindows, seedMaturityScenarios, type ScenarioReport } from "../../scripts/lib/maturityScenarios";
import { moveClockTo, restoreClock } from "../../scripts/lib/movedClock";

// The dev scenario seed, run for real against the test database: through the real services with a moved clock, ending with the books balanced,
// the clock put back, nothing of anyone else touched, and a second run that builds nothing.

const INVESTOR_EMAIL = "seed-investor@test.example.local";
const MAKER_EMAIL = "seed-finance@test.example.local";
const CHECKER_EMAIL = "seed-admin@test.example.local";
const DAY = 24 * 60 * 60 * 1000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const todayUtc = () => new Date(isoDay(new Date()) + "T00:00:00Z");
const daysFromToday = (n: number) => isoDay(new Date(todayUtc().getTime() + n * DAY));

/** The real draft agreement with every field the dev template has, active. */
async function registerRealTemplate() {
  const pdfBytes = readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));
  const objectKey = `esign/templates/seed-test-${Date.now()}.pdf`;
  await putObject(objectKey, pdfBytes, "application/pdf");
  const { template } = await esignAdmin.registerTemplate("00000000-0000-0000-0000-000000000000", { name: PRIMARY_AGREEMENT_TEMPLATE_NAME, objectKey });
  const { role: investor } = await esignAdmin.createTemplateRole(template.id, { roleKey: EsignRoleKey.investor, label: "Investor", signingOrder: 1, required: true });
  const { role: witness } = await esignAdmin.createTemplateRole(template.id, { roleKey: EsignRoleKey.witness, label: "Witness", signingOrder: 2, required: false });
  for (const spec of AGREEMENT_FIELDS) {
    await esignAdmin.createField(template.id, {
      templateRoleId: spec.role === "investor" ? investor.id : witness.id,
      type: spec.type,
      label: spec.label,
      fillMode: spec.fillMode,
      dataBinding: spec.dataBinding,
      page: spec.page,
      position: positionFor(spec),
      required: spec.required,
    });
  }
  await publishTestTemplate(template.id);
}

async function setUp() {
  await createSpv({ name: "Seed test SPV" });
  const investor = await createApprovedInvestor({ email: INVESTOR_EMAIL, fullName: "Oliver Testwell", phone: "+447700900123" });
  await prisma.investorProfile.update({
    where: { id: investor.investorProfile.id },
    data: { address: "12 Example Street, London, EC1A 1BB, United Kingdom", identityDocumentType: "passport", identityDocumentNumber: "SEED1234567" },
  });
  await createValidatedAccount(investor.investorProfile.id, "Oliver Testwell");
  const maker = await createAdmin({ email: MAKER_EMAIL, roles: ["finance_admin"] });
  const checker = await createAdmin({ email: CHECKER_EMAIL, roles: ["admin"] });
  await registerRealTemplate();
  return { investor, maker, checker };
}

const options = { investorEmail: INVESTOR_EMAIL, makerEmail: MAKER_EMAIL, checkerEmail: CHECKER_EMAIL };
const byKey = (reports: ScenarioReport[], key: string) => reports.find((r) => r.key === key)!;

describe("the guard", () => {
  it("runs only with NODE_ENV exactly development, never production or test, and only against the local dev database", () => {
    const dev = "postgresql://u:p@localhost:5432/bricketx_portal_dev";
    expect(() => assertMaturitySeedAllowed({ NODE_ENV: "development", DATABASE_URL: dev })).not.toThrow();
    for (const NODE_ENV of ["production", "test", "", undefined, "Development"]) {
      expect(() => assertMaturitySeedAllowed({ NODE_ENV, DATABASE_URL: dev })).toThrow(/NODE_ENV is exactly "development"/);
    }
    expect(() => assertMaturitySeedAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_test" })).toThrow(/Refusing to run against database/);
    expect(() => assertMaturitySeedAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@db.example.com:5432/bricketx_portal_dev" })).toThrow(/Refusing to run against host/);
    expect(() => assertMaturitySeedAllowed({ NODE_ENV: "development" })).toThrow(/DATABASE_URL is not set/);
  });
});

describe("period windows", () => {
  it("are contiguous, cut at calendar quarter ends, and cover exactly the days asked for", () => {
    const windows = periodWindows(new Date("2025-11-02T00:00:00Z"), new Date("2026-09-30T00:00:00Z"));
    expect(windows.map((w) => [isoDay(w.start), isoDay(w.end)])).toEqual([
      ["2025-11-02", "2025-12-31"],
      ["2026-01-01", "2026-03-31"],
      ["2026-04-01", "2026-06-30"],
      ["2026-07-01", "2026-09-30"],
    ]);
    expect(periodWindows(new Date("2026-06-15T00:00:00Z"), new Date("2026-06-20T00:00:00Z")).map((w) => [isoDay(w.start), isoDay(w.end)])).toEqual([["2026-06-15", "2026-06-20"]]);
    expect(periodWindows(new Date("2026-07-01T00:00:00Z"), new Date("2026-06-30T00:00:00Z"))).toEqual([]);
  });
});

describe("the moved clock", () => {
  it("answers the moved time to new Date() and Date.now(), leaves other Dates alone, and is put back", () => {
    const before = Date.now();
    const target = new Date("2025-03-04T09:30:00Z");
    moveClockTo(target);
    try {
      expect(Math.abs(new Date().getTime() - target.getTime())).toBeLessThan(5_000);
      expect(Math.abs(Date.now() - target.getTime())).toBeLessThan(5_000);
      expect(new Date("2020-01-01T00:00:00Z").toISOString()).toBe("2020-01-01T00:00:00.000Z");
      expect(new Date(0).getTime()).toBe(0);
      expect(Date.UTC(2020, 0, 1)).toBe(1577836800000);
      expect(new Date() instanceof Date).toBe(true);
      expect(Object.getPrototypeOf(new Date()) === Date.prototype).toBe(true);
      expect(new Date(2020, 0, 1) instanceof Date).toBe(true);
      // The object store is told how far the clock has moved so what it signs is real time.
      expect(Math.abs((s3.config as unknown as { systemClockOffset: number }).systemClockOffset + (target.getTime() - before))).toBeLessThan(5_000);
    } finally {
      restoreClock();
    }
    expect(Math.abs(Date.now() - before)).toBeLessThan(60_000);
    expect((s3.config as unknown as { systemClockOffset: number }).systemClockOffset).toBe(0);
    restoreClock(); // twice is harmless
  });
});

describe("the maturity scenario seed", () => {
  it("builds all four through the real services, leaves the books balanced and the clock real, and touches nobody else", async () => {
    const people = await setUp();
    // Someone else's investment in another package that is past its maturity date: a pass that was not limited to the seed would mark it matured.
    const { pkg: otherPkg } = await createReturnsPackage({ name: "Someone else's package" });
    const bystander = await createActiveFor(otherPkg.id, { start: "2024-01-01", maturity: daysFromToday(-30), principal: "50000.00" });

    const started = Date.now();
    const reports = await seedMaturityScenarios(options);
    expect(Math.abs(Date.now() - started)).toBeLessThan(10 * 60_000); // the real clock is back
    expect((s3.config as unknown as { systemClockOffset: number }).systemClockOffset).toBe(0);
    expect(reports.map((r) => r.outcome)).toEqual(["built", "built", "built", "built"]);

    const soon = byKey(reports, "maturing_soon");
    const awaiting = byKey(reports, "matured_awaiting_choice");
    const planned = byKey(reports, "matured_with_plan");
    const running = byKey(reports, "active_early_exit");

    // Maturing in 20 days: active, the admins alerted, no notice sent to the investor.
    const a = await prisma.investment.findUniqueOrThrow({ where: { id: soon.investmentId! } });
    expect(a).toMatchObject({ status: "active" });
    expect(isoDay(a.maturityDate!)).toBe(daysFromToday(20));
    expect(a.maturityAlertSentAt).not.toBeNull();
    expect(a.maturityNoticeSentAt).toBeNull();

    // Matured awaiting a choice: settled, notice sent, the investor has not asked for anything.
    const b = await prisma.investment.findUniqueOrThrow({ where: { id: awaiting.investmentId! } });
    expect(b.status).toBe("matured");
    expect(isoDay(b.maturityDate!)).toBe(daysFromToday(-10));
    expect(b.maturityNoticeSentAt).not.toBeNull();
    expect(await prisma.maturitySettlement.findFirstOrThrow({ where: { investmentId: b.id } })).toMatchObject({ status: "settled" });
    expect(await prisma.maturityRequest.count({ where: { investmentId: b.id } })).toBe(0);

    // Matured with a confirmed reinvestment: settled, asked for, terms confirmed by the second admin.
    const c = await prisma.investment.findUniqueOrThrow({ where: { id: planned.investmentId! } });
    expect(c.status).toBe("matured");
    expect(isoDay(c.maturityDate!)).toBe(daysFromToday(-5));
    const request1 = await prisma.maturityRequest.findFirstOrThrow({ where: { investmentId: c.id } });
    expect(request1).toMatchObject({ status: "plan_confirmed" });
    expect(request1.planAmount?.toFixed(2)).toBe("120000.00");
    expect(request1.planConfirmedBy).toBe(people.checker.user.id);

    // Active, early exit possible.
    const d = await prisma.investment.findUniqueOrThrow({ where: { id: running.investmentId! } });
    expect(d.status).toBe("active");
    expect(isoDay(d.startDate!)).toBe(daysFromToday(-120));
    const investorId = (await prisma.user.findUniqueOrThrow({ where: { email: INVESTOR_EMAIL } })).id;
    const asked = await request(app).post(`/investments/${d.id}/early-exit`).set(authHeaderFor(investorId)).send({ message: "I would like to exit early." });
    expect(asked.status).toBe(201);

    // Each was built the real way: signed with a frozen range, activated by an approval of two different people, every event in time order.
    for (const inv of [a, b, c, d]) {
      const fresh = await prisma.investment.findUniqueOrThrow({ where: { id: inv.id } });
      expect(fresh.roiMinAnnual?.toFixed(2)).toBe("14.00");
      expect(fresh.agreementPartySnapshot).not.toBeNull();
      const events = await prisma.investmentEvent.findMany({ where: { investmentId: inv.id }, orderBy: { createdAt: "asc" } });
      expect(events.map((e) => e.type).slice(0, 6)).toEqual(["created", "agreement_signed", "funding_instructions_shown", "funds_received", "awaiting_approval", "activated"]);
      expect(isoDay(events[0].createdAt)).toBe(isoDay(fresh.startDate!));
      const approval = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: inv.id } });
      expect(approval.status).toBe("approved");
      expect(approval.maker).toBe(people.maker.user.id);
      expect(approval.checker).toBe(people.checker.user.id);
    }

    // The books: every transaction balanced, the returns accounts agree with the distributions, assets equal what is owed.
    await expectLedgerConsistent();
    expect(await checkReturnBalances()).toMatchObject({ consistent: true });
    expect(await computeAum()).toMatchObject({ reconciled: true, difference: "0.00" });

    // Nobody else was touched: the other package's investment is as it was, and the seed's packages hold only the seed's investments.
    expect(await prisma.investment.findUniqueOrThrow({ where: { id: bystander.investment.id } })).toMatchObject({ status: "active", maturityAlertSentAt: null });
    expect(await prisma.distribution.count({ where: { investmentId: bystander.investment.id } })).toBe(0);
    expect(await prisma.profitPeriod.count({ where: { packageId: otherPkg.id } })).toBe(0);
    const seedPackages = await prisma.package.findMany({ where: { name: { startsWith: "[Dev seed]" } }, select: { id: true } });
    expect(seedPackages).toHaveLength(4);
    expect(await prisma.investment.count({ where: { packageId: { in: seedPackages.map((p) => p.id) }, investorId: { not: a.investorId } } })).toBe(0);
  }, 600_000);

  it("run again builds nothing and changes nothing; asking for one scenario builds only that one", async () => {
    await setUp();
    const first = await seedMaturityScenarios({ ...options, only: ["matured_awaiting_choice"] });
    expect(first.map((r) => [r.key, r.outcome])).toEqual([["matured_awaiting_choice", "built"]]);
    expect(await prisma.investment.count()).toBe(1);
    const counts = async () => ({
      investments: await prisma.investment.count(),
      transactions: await prisma.ledgerTransaction.count(),
      approvals: await prisma.approvalRequest.count(),
      periods: await prisma.profitPeriod.count(),
      packages: await prisma.package.count(),
    });
    const before = await counts();

    const again = await seedMaturityScenarios({ ...options, only: ["matured_awaiting_choice"] });
    expect(again).toEqual([expect.objectContaining({ key: "matured_awaiting_choice", outcome: "already_there", internalRef: first[0].internalRef, status: "matured" })]);
    expect(await counts()).toEqual(before);

    // The rest can still be added afterwards, and the first is left alone.
    const rest = await seedMaturityScenarios({ ...options, only: ["matured_awaiting_choice", "active_early_exit"] });
    expect(rest.map((r) => [r.key, r.outcome])).toEqual([["matured_awaiting_choice", "already_there"], ["active_early_exit", "built"]]);
    expect((await counts()).investments).toBe(2);
    await expectLedgerConsistent();
  }, 600_000);

  it("refuses with a plain message when the accounts or the template it needs are missing, and builds nothing", async () => {
    await expect(seedMaturityScenarios(options)).rejects.toThrow(/No investor seed-investor@test.example.local exists/);
    await createApprovedInvestor({ email: INVESTOR_EMAIL, fullName: "Oliver Testwell" });
    await expect(seedMaturityScenarios(options)).rejects.toThrow(/No account seed-finance@test.example.local exists/);
    await createAdmin({ email: MAKER_EMAIL, roles: ["finance_admin"] });
    await createAdmin({ email: CHECKER_EMAIL, roles: ["finance_admin"] });
    await expect(seedMaturityScenarios(options)).rejects.toThrow(/does not hold the admin role/);
    await prisma.userRole.deleteMany({ where: { user: { email: CHECKER_EMAIL } } });
    await prisma.userRole.create({ data: { userId: (await prisma.user.findUniqueOrThrow({ where: { email: CHECKER_EMAIL } })).id, roleKey: "admin" } });
    await expect(seedMaturityScenarios(options)).rejects.toThrow(/no active agreement template/);
    expect(await prisma.investment.count()).toBe(0);
    expect(await prisma.package.count()).toBe(0);
  });
});
