import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import * as esignAdmin from "../../src/esign/adminService";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import { AGREEMENT_FIELDS, positionFor } from "../../scripts/lib/agreementTemplateFields";
import { ManifestStore, assertManifestOutsideRepo } from "../../scripts/lib/demoManifest";
import { PACKAGE_NAMES, PERSON_ROLES, assertRealDemoSeedAllowed, assignPerson, eligibleInvestors, seedRealDemo, type PackageKey, type StageName } from "../../scripts/lib/realDemoSeed";
import { expectLedgerConsistent } from "../helpers/ledger";
import { publishTestTemplate } from "../factories/esign";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { validatedAccountData } from "../factories/bank";
import { WALKTHROUGH_KEY, seedAdminWalkthrough } from "../../scripts/lib/adminWalkthrough";

// scripts/lib/realDemoSeed.ts fills the real catalog with demo data through the real services. Run here against the test database with a small
// catalog of the same package names: the guard, the record it keeps outside the repository, who plays which part, a timeline that earns (Platinum)
// and the statuses that do not (Gold), and that a second run makes nothing twice.

const EMAILS = { makerEmail: "demo-finance@test.example.local", checkerEmail: "demo-admin@test.example.local", checker2Email: "demo-admin-2@test.example.local" };
const REPO_ROOT = join(__dirname, "..", "..");

describe("the guard", () => {
  const dev = { DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_dev", NODE_ENV: "development", AIRWALLEX_BASE_URL: "https://api-demo.airwallex.com" };

  it("allows the local dev database in development against an Airwallex sandbox, and nothing else", () => {
    expect(() => assertRealDemoSeedAllowed(dev)).not.toThrow();
    const refused = [
      { ...dev, NODE_ENV: "production" },
      { ...dev, NODE_ENV: "test" },
      { ...dev, NODE_ENV: undefined },
      { ...dev, APP_ENV: "staging" },
      { ...dev, DATABASE_URL: "postgresql://u:secretpw@db.example.com:5432/bricketx_portal_dev" },
      { ...dev, DATABASE_URL: "postgresql://u:secretpw@localhost:5432/bricketx_portal_test" },
      { ...dev, DATABASE_URL: undefined },
      { ...dev, DATABASE_URL: "not a url secretpw" },
      { ...dev, AIRWALLEX_BASE_URL: "https://api.airwallex.com" },
      { ...dev, AIRWALLEX_BASE_URL: undefined },
    ];
    for (const env of refused) {
      let message = "";
      try {
        assertRealDemoSeedAllowed(env);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, JSON.stringify({ ...env, DATABASE_URL: env.DATABASE_URL ? "set" : undefined })).not.toBe("");
      expect(message).not.toContain("secretpw");
    }
  });
});

describe("the manifest", () => {
  it("keeps ids, steps and people on disk, outside the repository, and a new reader finds them", () => {
    const path = join(mkdtempSync(join(tmpdir(), "demo-manifest-")), "nested", "manifest.json");
    const first = new ManifestStore(path);
    expect(first.id("inv:a")).toBeUndefined();
    first.setId("inv:a", "11111111-1111-1111-1111-111111111111");
    first.setPerson("plat_q", "22222222-2222-2222-2222-222222222222");
    first.markDone("stage:platinum");
    expect(existsSync(path)).toBe(true);

    const second = new ManifestStore(path);
    expect(second.id("inv:a")).toBe("11111111-1111-1111-1111-111111111111");
    expect(second.person("plat_q")).toBe("22222222-2222-2222-2222-222222222222");
    expect(second.done("stage:platinum")).toBe(true);
    expect(second.done("stage:bronze")).toBe(false);
    // It holds ids only: nothing in it looks like a name, an address or a secret.
    expect(readFileSync(path, "utf8")).not.toMatch(/@|password|secret/i);
  });

  it("refuses a path inside the repository", () => {
    expect(() => assertManifestOutsideRepo(join(REPO_ROOT, "scripts", "manifest.json"), REPO_ROOT)).toThrow(/outside the repository/);
    expect(() => assertManifestOutsideRepo(join(tmpdir(), "manifest.json"), REPO_ROOT)).not.toThrow();
  });

  it("gives the same person the same part on every run, wrapping round when there are fewer people than parts", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "demo-manifest-")), "m.json");
    const pool = [1, 2, 3].map((n) => ({ id: `id-${n}`, userId: `user-${n}`, fullName: `Person ${n}` }));
    const manifest = new ManifestStore(path);
    const first = PERSON_ROLES.map((role) => assignPerson(manifest, role, pool, PERSON_ROLES).id);
    expect(first.slice(0, 4)).toEqual(["id-1", "id-2", "id-3", "id-1"]);
    const again = PERSON_ROLES.map((role) => assignPerson(new ManifestStore(path), role, [...pool].reverse(), PERSON_ROLES).id);
    expect(again).toEqual(first);
  });
});

async function registerRealTemplate() {
  const pdfBytes = readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));
  const objectKey = `esign/templates/real-demo-test-${Date.now()}.pdf`;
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

/** The six real package names on a small catalog: Platinum pays every cadence, Gold only yearly. */
async function setUpWorld() {
  await createAdmin({ email: EMAILS.makerEmail, roles: ["finance_admin"] });
  await createAdmin({ email: EMAILS.checkerEmail, roles: ["admin"] });
  await createAdmin({ email: EMAILS.checker2Email, roles: ["admin"] });
  await registerRealTemplate();
  const quarterly = await createCategory({ name: "Quarterly category", payoutCadence: "quarterly" });
  const half = await createCategory({ name: "Half-yearly category", payoutCadence: "half_yearly" });
  const yearly = await createCategory({ name: "Yearly category", payoutCadence: "yearly" });
  for (const [key, name] of Object.entries(PACKAGE_NAMES) as [PackageKey, string][]) {
    await createPublishedPackageWithAllocations({
      name,
      tenureYears: 4,
      allocations: key === "platinum" ? [{ categoryId: quarterly.id, weight: "0.4000" }, { categoryId: half.id, weight: "0.3000" }, { categoryId: yearly.id, weight: "0.3000" }] : [{ categoryId: yearly.id, weight: "1.0000" }],
    });
  }
  // Throwaway investors, as the earlier dev seeds left them: approved, on the .test domain, with a bank account Airwallex validated.
  for (let i = 1; i <= 7; i += 1) {
    const { investorProfile, kycProfile } = await createApprovedInvestor({ email: `demo-investor-${i}@example.test`, fullName: `Demo Investor ${i}`, phone: "+447700900124" });
    await prisma.investorProfile.update({
      where: { id: investorProfile.id },
      data: { identityDocumentType: "passport", identityDocumentNumber: `DEMO${i}0000`, country: "GB", nationality: "GB", address: "12 Example Street, London, EC1A 1BB, United Kingdom" },
    });
    await prisma.kycIndividualDetails.create({ data: { kycProfileId: kycProfile.id, residentialAddress: "12 Example Street, London, EC1A 1BB, United Kingdom" } });
    await prisma.investingAccount.create({ data: validatedAccountData(investorProfile.id, investorProfile.fullName) });
  }
  expect((await eligibleInvestors(false)).length).toBe(7);
}

const newManifest = () => new ManifestStore(join(mkdtempSync(join(tmpdir(), "demo-seed-")), "manifest.json"));
const run = (manifest: ManifestStore, only: StageName[]) => seedRealDemo({ manifest, only, ...EMAILS });

describe("the demo seed", () => {
  it("leaves each Gold investment in the status that was asked for, and a second run makes nothing twice", async () => {
    await setUpWorld();
    const manifest = newManifest();
    await run(manifest, ["gold"]);

    const status = async (key: string) => (await prisma.investment.findUniqueOrThrow({ where: { id: manifest.id(key)! } })).status;
    expect(await status("inv:gold_draft")).toBe("draft");
    expect(await status("inv:gold_signed")).toBe("pending_funding");
    expect(await status("inv:gold_short")).toBe("funding_shortfall");
    expect(await status("inv:gold_pending")).toBe("pending_approval");
    const short = await prisma.investment.findUniqueOrThrow({ where: { id: manifest.id("inv:gold_short")! } });
    expect(short.amountReceived!.toFixed(2)).toBe("60000.00");
    expect(short.principal.toFixed(2)).toBe("90000.00"); // the signed figure is never overwritten
    expect(await prisma.approvalRequest.count({ where: { entityId: manifest.id("inv:gold_pending")!, status: "pending" } })).toBe(1);
    await expectLedgerConsistent();

    const counts = async () => [await prisma.investment.count(), await prisma.ledgerTransaction.count(), await prisma.approvalRequest.count(), await prisma.esignEnvelope.count()];
    const before = await counts();
    await run(new ManifestStore(manifest.path), ["gold"]);
    expect(await counts()).toEqual(before);
    await run(manifest, ["gold"]);
    expect(await counts()).toEqual(before);
  });

  it("starts the Platinum investments in the past, publishes every profit period, and puts the clock back", async () => {
    await setUpWorld();
    const manifest = newManifest();
    const realNow = Date.now();
    await run(manifest, ["platinum"]);
    expect(Math.abs(Date.now() - realNow)).toBeLessThan(5 * 60 * 1000); // the moved clock is restored

    const rows = await prisma.investment.findMany({ where: { id: { in: ["inv:plat_q", "inv:plat_h", "inv:plat_y"].map((k) => manifest.id(k)!) } }, orderBy: { principal: "desc" } });
    expect(rows.map((r) => [r.status, r.payoutFrequency])).toEqual([["active", "quarterly"], ["active", "half_yearly"], ["active", "yearly"]]);
    for (const r of rows) {
      expect(r.startDate!.getTime()).toBeLessThan(realNow - 390 * 24 * 60 * 60 * 1000);
      expect(r.roiMinAnnual).not.toBeNull();
    }
    const periods = await prisma.profitPeriod.findMany({ orderBy: { periodStart: "asc" } });
    expect(periods.length).toBeGreaterThanOrEqual(4);
    expect(periods.every((p) => p.status === "published")).toBe(true);
    // Contiguous: each starts the day after the one before ended.
    for (let i = 1; i < periods.length; i += 1) expect(periods[i].periodStart.getTime() - periods[i - 1].periodEnd.getTime()).toBe(24 * 60 * 60 * 1000);
    // Every investment earned in every period (the later two started a few days into the first one, so they earned in it too).
    expect(await prisma.distribution.count({ where: { investmentId: { in: rows.map((r) => r.id) } } })).toBe(periods.length * 3);
    await expectLedgerConsistent();

    // Re-running changes nothing.
    const before = [await prisma.investment.count(), await prisma.profitPeriod.count(), await prisma.distribution.count(), await prisma.ledgerTransaction.count()];
    await run(manifest, ["platinum"]);
    expect([await prisma.investment.count(), await prisma.profitPeriod.count(), await prisma.distribution.count(), await prisma.ledgerTransaction.count()]).toEqual(before);
  });

  it("refuses to start without the real packages or the agreement template", async () => {
    await createAdmin({ email: EMAILS.makerEmail, roles: ["finance_admin"] });
    await createAdmin({ email: EMAILS.checkerEmail, roles: ["admin"] });
    await createAdmin({ email: EMAILS.checker2Email, roles: ["admin"] });
    await expect(run(newManifest(), ["gold"])).rejects.toThrow(/agreement template/);
    await registerRealTemplate();
    await expect(run(newManifest(), ["gold"])).rejects.toThrow(/Expected exactly one published package/);
  });
});

// scripts/lib/adminWalkthrough.ts: one Gold investment active from 1 October 2025, made as the demo seed makes its own, and nothing after it.
describe("the admin walkthrough", () => {
  const walk = (manifest: ManifestStore, investorName: string) => seedAdminWalkthrough({ manifest, investorName, makerEmail: EMAILS.makerEmail, checkerEmail: EMAILS.checkerEmail });

  it("activates one yearly Gold investment at the minimum on 1 October 2025, approved by the two admins, makes nothing after it, and a rerun makes nothing twice", async () => {
    await setUpWorld();
    const manifest = newManifest();
    const realNow = Date.now();
    const result = await walk(manifest, "Demo Investor 3");
    expect(Math.abs(Date.now() - realNow)).toBeLessThan(5 * 60 * 1000); // the moved clock is restored

    expect(result).toMatchObject({ investor: "Demo Investor 3", namedInvestor: true, payoutFrequency: "yearly", startDate: "2025-10-01", resumed: false });
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id: manifest.id(WALKTHROUGH_KEY)! }, include: { package: true } });
    expect(inv.package.name).toBe(PACKAGE_NAMES.gold);
    expect([inv.status, inv.internalRef, inv.principal.toFixed(2)]).toEqual(["active", result.reference, inv.package.minInvestment.toFixed(2)]);
    expect(inv.amountReceived!.toFixed(2)).toBe(inv.principal.toFixed(2));
    expect(inv.roiMinAnnual).not.toBeNull();

    const maker = await prisma.user.findUniqueOrThrow({ where: { email: EMAILS.makerEmail } });
    const checker = await prisma.user.findUniqueOrThrow({ where: { email: EMAILS.checkerEmail } });
    const request = await prisma.approvalRequest.findFirstOrThrow({ where: { entityId: inv.id, entityType: "investment" } });
    expect([request.status, request.maker, request.checker]).toEqual(["approved", maker.id, checker.id]);

    expect(await prisma.profitPeriod.count()).toBe(0);
    expect(await prisma.distribution.count()).toBe(0);
    expect(await prisma.payout.count()).toBe(0);
    expect(await prisma.statementBatch.count()).toBe(0);
    await expectLedgerConsistent();

    const counts = async () => [await prisma.investment.count(), await prisma.ledgerTransaction.count(), await prisma.approvalRequest.count(), await prisma.esignEnvelope.count()];
    const before = await counts();
    const again = await walk(new ManifestStore(manifest.path), "Demo Investor 3");
    expect(again).toMatchObject({ reference: result.reference, resumed: true });
    expect(await counts()).toEqual(before);
  });

  it("uses another eligible investor when the named one is not there", async () => {
    await setUpWorld();
    const result = await walk(newManifest(), "Nobody Of That Name");
    expect(result.namedInvestor).toBe(false);
    expect(result.investor).toMatch(/^Demo Investor \d$/);
  });

  it("stops, making nothing, while Gold has a profit period", async () => {
    await setUpWorld();
    const gold = await prisma.package.findFirstOrThrow({ where: { name: PACKAGE_NAMES.gold } });
    const maker = await prisma.user.findUniqueOrThrow({ where: { email: EMAILS.makerEmail } });
    const { createPeriod } = await import("../../src/returns/periods");
    await createPeriod(maker.id, { packageId: gold.id, periodStart: "2026-01-01", periodEnd: "2026-03-31", rateAnnual: "20" });
    await expect(walk(newManifest(), "Demo Investor 3")).rejects.toThrow(/already has profit periods: 2026-01-01 to 2026-03-31/);
    expect(await prisma.investment.count()).toBe(0);
  });
});
