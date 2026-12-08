import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import * as esignAdmin from "../../src/esign/adminService";
import { publishTestTemplate } from "../factories/esign";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import { verifyPassword } from "../../src/lib/password";
import { expectLedgerConsistent } from "../helpers/ledger";
import { createAdmin } from "../factories/users";
import { createSpv } from "../factories/catalog";
import { AGREEMENT_FIELDS, positionFor } from "../../scripts/lib/agreementTemplateFields";
import { assertPoolSeedAllowed, POOL_SEED_DISCLAIMER_HTML, POOL_SEED_INVESTORS, readSeedPassword, seedPoolScenarios } from "../../scripts/lib/poolScenarios";
import { payInvestment, pendingPoolRequest, poolApi, createAdminWith } from "../factories/pools";

// The dev pool seed, run for real against the test database: through the real services, building a placeholder disclaimer only when none exists, three
// throwaway investors, their pooling-accepted investments and one pool; a second run builds nothing.

const MAKER_EMAIL = "seed-finance@test.example.local";
const ADMIN_EMAIL = "seed-admin@test.example.local";
const PASSWORD = "Pool-Seed-Passw0rd!";
const validated = async () => ({ outcome: "validated" as const });
const options = { password: PASSWORD, makerEmail: MAKER_EMAIL, adminEmail: ADMIN_EMAIL, validate: validated };

async function registerRealTemplate() {
  const pdfBytes = readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));
  const objectKey = `esign/templates/pool-seed-test-${Date.now()}.pdf`;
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
  await createSpv({ name: "Pool seed test SPV" });
  await createAdmin({ email: MAKER_EMAIL, roles: ["finance_admin"] });
  await createAdmin({ email: ADMIN_EMAIL, roles: ["admin"] });
  await registerRealTemplate();
}

describe("the guard", () => {
  const dev = "postgresql://u:p@localhost:5432/bricketx_portal_dev";
  it("runs only with NODE_ENV exactly development and against the local dev database", () => {
    expect(() => assertPoolSeedAllowed({ NODE_ENV: "development", DATABASE_URL: dev })).not.toThrow();
    for (const NODE_ENV of ["production", "test", "", undefined]) expect(() => assertPoolSeedAllowed({ NODE_ENV, DATABASE_URL: dev })).toThrow(/NODE_ENV is exactly "development"/);
    expect(() => assertPoolSeedAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_test" })).toThrow(/Refusing to run against database/);
    expect(() => assertPoolSeedAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@db.example.com:5432/bricketx_portal_dev" })).toThrow(/Refusing to run against host/);
  });
  it("needs a real password and never echoes it", () => {
    expect(() => readSeedPassword({})).toThrow(/DEV_SEED_PASSWORD/);
    try {
      readSeedPassword({ DEV_SEED_PASSWORD: "short" });
    } catch (err) {
      expect(String(err)).not.toContain("short");
    }
    expect(readSeedPassword({ DEV_SEED_PASSWORD: PASSWORD })).toBe(PASSWORD);
  });
});

describe("the pool seed", () => {
  it("builds the disclaimer, three throwaway investors, their investments and one pool, through the real services", async () => {
    await setUp();
    const report = await seedPoolScenarios(options);

    // The placeholder says what it is, and it is what investors are offered.
    expect(report.disclaimer.outcome).toBe("authored");
    const settings = await prisma.poolingSettings.findUniqueOrThrow({ where: { id: true } });
    expect(settings.disclaimerHtml).toBe(POOL_SEED_DISCLAIMER_HTML);
    expect(settings.disclaimerHtml).toContain("DEV TEST — not legal text");

    // Three throwaway investors on the .test domain, approved, with a validated account, and the shared password.
    for (const spec of POOL_SEED_INVESTORS) {
      expect(spec.email.endsWith("@example.test")).toBe(true);
      const user = await prisma.user.findUniqueOrThrow({ where: { email: spec.email }, include: { investorProfile: { include: { investingAccounts: true } } } });
      expect(user.status).toBe("active");
      expect(user.investorProfile!.kycStatus).toBe("approved");
      expect(user.investorProfile!.investingAccounts).toHaveLength(1);
      expect(user.investorProfile!.investingAccounts[0].validationStatus).toBe("validated");
      expect(await verifyPassword(user.password, PASSWORD)).toBe(true);
    }

    // Each investment: pooling accepted, in the one dev package, under its minimum.
    const byKey = Object.fromEntries(report.investors.map((r) => [r.key, r]));
    expect(report.investors.map((r) => r.investment)).toEqual(["built", "built", "built"]);
    const rows = await prisma.investment.findMany({ where: { id: { in: report.investors.map((r) => r.investmentId!) } }, include: { package: true } });
    for (const row of rows) {
      expect(row.package.name).toBe("[Dev seed] Pooled investments");
      expect(row.package.minInvestment.toFixed(2)).toBe("50000.00");
      expect(row.principal.lt(row.package.minInvestment)).toBe(true);
      expect(row.poolingAcceptedAt).not.toBeNull();
      expect(row.poolingAcceptedText).toBe(POOL_SEED_DISCLAIMER_HTML);
    }
    const statusOf = (key: string) => rows.find((r) => r.id === byKey[key].investmentId)!.status;
    expect(statusOf("funded_one")).toBe("funding_received");
    expect(statusOf("funded_two")).toBe("funding_received");
    expect(statusOf("awaiting_funds")).toBe("pending_funding");

    // One pool of the three, formed and waiting for the third member's money: no approval yet.
    expect(report.pool).toMatchObject({ outcome: "built", status: "forming", members: 3 });
    const pool = await prisma.investmentPool.findFirstOrThrow({ include: { members: true } });
    expect(pool.members.map((m) => m.id).sort()).toEqual(report.investors.map((r) => r.investmentId!).sort());
    expect(await pendingPoolRequest(pool.id)).toBeNull();
    const maker = await prisma.user.findUniqueOrThrow({ where: { email: MAKER_EMAIL } });
    expect(pool.createdBy).toBe(maker.id);
    expect(await prisma.approvalRequest.count()).toBe(0);
    await expectLedgerConsistent();
  });

  it("a second run builds nothing and leaves everything as it is", async () => {
    await setUp();
    const first = await seedPoolScenarios(options);
    const counts = async () => [await prisma.user.count(), await prisma.investment.count(), await prisma.investmentPool.count(), await prisma.investmentPoolEvent.count(), await prisma.ledgerTransaction.count(), await prisma.poolingSettings.count()];
    const before = await counts();
    const second = await seedPoolScenarios(options);
    expect(await counts()).toEqual(before);
    expect(second.disclaimer.outcome).toBe("left_as_it_is");
    expect(second.investors.map((r) => [r.account, r.investment])).toEqual([["already_exists", "already_there"], ["already_exists", "already_there"], ["already_exists", "already_there"]]);
    expect(second.pool).toMatchObject({ outcome: "already_there", internalRef: first.pool.internalRef });
  });

  it("never overwrites a disclaimer that someone has already written", async () => {
    await setUp();
    const admin = await createAdminWith(["admin"]);
    await poolApi.saveDisclaimer(admin, "<p>The real wording, written by a person.</p>");
    const report = await seedPoolScenarios(options);
    expect(report.disclaimer).toMatchObject({ outcome: "left_as_it_is", version: 1 });
    expect((await prisma.poolingSettings.findUniqueOrThrow({ where: { id: true } })).disclaimerHtml).toContain("The real wording");
    const investment = await prisma.investment.findUniqueOrThrow({ where: { id: report.investors[0].investmentId! } });
    expect(investment.poolingAcceptedText).toContain("The real wording");
  });

  it("leaves a pool the third investor's money completes to the normal path: ready, one approval", async () => {
    await setUp();
    const report = await seedPoolScenarios(options);
    const third = report.investors.find((r) => r.key === "awaiting_funds")!;
    const investment = await prisma.investment.findUniqueOrThrow({ where: { id: third.investmentId! }, include: { investor: true } });
    await payInvestment(investment, investment.investor.fullName);
    const pool = await prisma.investmentPool.findFirstOrThrow();
    expect(pool.status).toBe("awaiting_approval");
    expect(await pendingPoolRequest(pool.id)).not.toBeNull();
    expect(await prisma.approvalRequest.count({ where: { entityType: "investment_pool" } })).toBe(1);
    expect(await prisma.approvalRequest.count({ where: { entityType: "investment" } })).toBe(0);
  });

  it("does not touch an investor it did not create", async () => {
    await setUp();
    const stranger = await prisma.user.create({ data: { email: "pool-seed-1@example.test", password: "x", status: "active", emailVerified: true, createdAt: new Date(), updatedAt: new Date() } });
    await expect(seedPoolScenarios(options)).rejects.toThrow(/not an investor/);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: stranger.id } })).password).toBe("x");
    expect(await prisma.investment.count()).toBe(0);
  });
});
