import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { Prisma } from "../../src/generated/prisma/client";
import {
  ResetRefused,
  ResetVerificationFailed,
  assertResetAllowed,
  normName,
  resetToRealCatalog,
  selectCatalog,
  type RealCatalogSpec,
} from "../../scripts/lib/realCatalogReset";
import { expectLedgerConsistent, postLedgerTransaction, uniqueIdempotencyKey } from "../helpers/ledger";
import { createCategory, createDraftPackage, createPublishedPackageWithAllocations, createSpv } from "../factories/catalog";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createTestInvestment } from "../factories/investments";
import { Q1, Q2, createActiveFor, publishAndAccrue, twoAdmins } from "../factories/returns";
import { insertProject } from "../factories/categoryProjects";

// scripts/lib/realCatalogReset.ts keeps the named packages, categories and SPVs of a dev database and removes the rest with everything that
// depends on them, in one transaction that checks the ledger and every foreign key before it commits.

const TEST_DB = ["bricketx_portal_test"];

describe("the guard", () => {
  const dev = { DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_dev", NODE_ENV: "development" };

  it("allows exactly the local dev database in development", () => {
    expect(() => assertResetAllowed(dev)).not.toThrow();
    expect(() => assertResetAllowed({ ...dev, DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/bricketx_portal_dev" })).not.toThrow();
  });

  it("refuses tests, staging, production, a remote host, another database and a missing or malformed URL, without printing the URL", () => {
    const refused = [
      { ...dev, NODE_ENV: "test" },
      { ...dev, NODE_ENV: "production" },
      { ...dev, NODE_ENV: undefined },
      { ...dev, APP_ENV: "staging" },
      { ...dev, DATABASE_URL: "postgresql://u:secretpw@db.example.com:5432/bricketx_portal_dev" },
      { ...dev, DATABASE_URL: "postgresql://u:secretpw@localhost:5432/bricketx_portal_test" },
      { ...dev, DATABASE_URL: undefined },
      { ...dev, DATABASE_URL: "not a url secretpw" },
    ];
    for (const env of refused) {
      let message = "";
      try {
        assertResetAllowed(env);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, JSON.stringify({ ...env, DATABASE_URL: env.DATABASE_URL ? "set" : undefined })).not.toBe("");
      expect(message).not.toContain("secretpw");
    }
  });
});

describe("selecting what to keep", () => {
  const rows = {
    packages: [
      { id: "p1", name: "SILVER", status: "published" },
      { id: "p2", name: "Silver", status: "archived" },
      { id: "p3", name: "Other", status: "published" },
    ],
    categories: [{ id: "c1", name: "Gold  Trading", spvId: "s1" }],
    spvs: [
      { id: "s1", name: "Alpha Holdings Ltd -Dubai Branch" },
      { id: "s2", name: "Beta Mining · Beta Limited" },
    ],
  };
  const spec: RealCatalogSpec = { packages: ["Silver"], categories: ["gold trading"], spvs: ["Alpha Holdings Ltd - Dubai Branch", "Beta Mining · Beta Limited"], protectedPackage: null, clearInvestmentsOf: [], move: null };

  it("matches case-insensitively, ignores spaces around a hyphen, and keeps the live one of a live and an archived pair", () => {
    expect(normName("Alpha Holdings Ltd - Dubai Branch")).toBe(normName("Alpha Holdings Ltd -Dubai Branch"));
    const sel = selectCatalog(rows, spec);
    expect(sel.problems).toEqual([]);
    expect(sel.keepPackages).toEqual(["p1"]);
    expect(sel.keepCategories).toEqual(["c1"]);
    expect(sel.keepSpvs).toEqual(["s1", "s2"]);
  });

  it("reports a name that matches nothing, and two live rows of one name, instead of guessing", () => {
    const missing = selectCatalog(rows, { ...spec, packages: ["Nothing"] });
    expect(missing.problems).toEqual(['No package is named "Nothing".']);
    const twice = selectCatalog({ ...rows, packages: [...rows.packages, { id: "p4", name: "silver", status: "published" }] }, spec);
    expect(twice.problems[0]).toContain("2 live packages");
  });

  it("needs the SPV a category moves to to be one of those kept", () => {
    const sel = selectCatalog(rows, { ...spec, spvs: ["Beta Mining · Beta Limited"], move: { category: "Gold Trading", toSpv: "Alpha Holdings Ltd - Dubai Branch" } });
    expect(sel.problems.some((p) => p.includes("not on the list of SPVs to keep"))).toBe(true);
  });
});

const count = async () => ({
  packages: await prisma.package.count(),
  categories: await prisma.category.count(),
  spvs: await prisma.spv.count(),
  investments: await prisma.investment.count(),
  distributions: await prisma.distribution.count(),
  profitPeriods: await prisma.profitPeriod.count(),
  ledgerTransactions: await prisma.ledgerTransaction.count(),
  ledgerAccounts: await prisma.ledgerAccount.count(),
  approvals: await prisma.approvalRequest.count(),
  sites: await prisma.site.count(),
});

async function buildWorld() {
  const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
  const keepSpv = await createSpv({ name: "Keep SPV" });
  const goneSpv = await createSpv({ name: "Gone SPV" });
  const keepCat = await createCategory({ spvId: keepSpv.id, name: "Keep Category" });
  const movingCat = await createCategory({ spvId: goneSpv.id, name: "Moving Category" });
  const goneCat = await createCategory({ spvId: goneSpv.id, name: "Gone Category" });

  const keepPkg = (await createPublishedPackageWithAllocations({ name: "Keep Package", allocations: [{ categoryId: keepCat.id, weight: "0.5000" }, { categoryId: movingCat.id, weight: "0.5000" }] })).package;
  const gonePkg = (await createPublishedPackageWithAllocations({ name: "Gone Package", allocations: [{ categoryId: goneCat.id, weight: "0.5000" }, { categoryId: keepCat.id, weight: "0.5000" }] })).package;
  // A second package of the kept name, archived: it goes, the live one stays.
  const archivedTwin = await createDraftPackage({ name: "Keep Package" });
  await prisma.package.update({ where: { id: archivedTwin.id }, data: { status: "archived" } });

  // K1 stays. O1 is an old investment of the kept package whose frozen allocation names the removed category (like the old test investments of
  // the Multi-Asset Fund): it goes, and so does the Q1 period only it earned in. G1 belongs to the removed package.
  const k1 = await createActiveFor(keepPkg.id, { start: "2026-04-01", principal: "100000.00" });
  const o1 = await createActiveFor(keepPkg.id, { start: "2026-01-01", principal: "100000.00" });
  await prisma.investmentAllocation.deleteMany({ where: { investmentId: o1.investment.id } });
  await prisma.investmentAllocation.create({ data: { investmentId: o1.investment.id, categoryId: goneCat.id, weight: "1.0000" } });
  const g1 = await createActiveFor(gonePkg.id, { start: "2026-01-01", principal: "100000.00" });

  const { maker, checker } = await twoAdmins();
  const keepQ1 = await publishAndAccrue(maker, checker, keepPkg.id, Q1, "16");
  const keepQ2 = await publishAndAccrue(maker, checker, keepPkg.id, Q2, "16");
  const goneQ1 = await publishAndAccrue(maker, checker, gonePkg.id, Q1, "16");

  const goneSite = await insertProject(goneCat.id, superAdmin.id, { name: "Gone project" });
  const keepSite = await insertProject(keepCat.id, superAdmin.id, { name: "Keep project" });

  // An old package that stays but whose investments are all test data: an unfunded one has no frozen allocation, yet goes with the rest.
  const oldPkg = (await createPublishedPackageWithAllocations({ name: "Old Package", allocations: [{ categoryId: keepCat.id, weight: "1.0000" }] })).package;
  const d1 = await createTestInvestment({ investorId: (await createApprovedInvestor({ fullName: "Amara Okafor" })).investorProfile.id, packageId: oldPkg.id, status: "pending_funding" });

  const spec: RealCatalogSpec = {
    packages: ["Keep Package", "Old Package"],
    categories: ["Keep Category", "Moving Category"],
    spvs: ["Keep SPV"],
    protectedPackage: null,
    clearInvestmentsOf: ["Old Package"],
    move: { category: "Moving Category", toSpv: "Keep SPV" },
  };
  return { oldPkg, d1, superAdmin, keepSpv, goneSpv, keepCat, movingCat, goneCat, keepPkg, gonePkg, archivedTwin, k1, o1, g1, keepQ1, keepQ2, goneQ1, goneSite, keepSite, spec };
}

describe("resetToRealCatalog", () => {
  it("a dry run reports what an apply would do and leaves every table as it was", async () => {
    const w = await buildWorld();
    const before = await count();

    const report = await resetToRealCatalog(prisma, w.spec, { apply: false, allowedDatabases: TEST_DB });

    expect(report.applied).toBe(false);
    expect(await count()).toEqual(before);
    expect((await prisma.category.findUniqueOrThrow({ where: { id: w.movingCat.id } })).spvId).toBe(w.goneSpv.id); // the move is not made on a dry run
    expect(report.keptPackages).toEqual(["Keep Package", "Old Package"]);
    expect(report.removedPackages.sort()).toEqual(["Gone Package", "Keep Package"]); // the gone one and the archived twin
    expect(report.removedCategories).toEqual(["Gone Category"]);
    expect(report.removedSpvs).toEqual(["Gone SPV"]);
    expect(report.sets.investments).toBe(3); // O1, G1 and the unfunded one of the package that is cleared
    expect(report.rows.investments).toBe(3);
    expect(report.rows.ledger_transactions).toBeGreaterThanOrEqual(2);
    expect(report.checks.every((c) => c.ok)).toBe(true);
    expect(report.files.prefixes).toContain(`packages/${w.gonePkg.id}/`);
    expect(await prisma.auditLog.count({ where: { action: "dev_catalog_reset" } })).toBe(0);
  });

  it("an apply moves the category (audited), removes the rest with its dependents, keeps the ledger balanced and leaves what was kept untouched", async () => {
    const w = await buildWorld();
    const k1Distributions = await prisma.distribution.findMany({ where: { investmentId: w.k1.investment.id }, select: { id: true } });
    const k1Postings = await prisma.ledgerPosting.count({ where: { transaction: { sourceType: "distribution", sourceId: { in: k1Distributions.map((d) => d.id) } } } });
    expect(k1Distributions).toHaveLength(1); // K1 started on 1 April, so it earned in Q2 only

    const report = await resetToRealCatalog(prisma, w.spec, { apply: true, actorId: w.superAdmin.id, allowedDatabases: TEST_DB });

    expect(report.applied).toBe(true);
    expect(report.checks.every((c) => c.ok)).toBe(true);

    // The catalog.
    expect((await prisma.package.findMany({ select: { id: true } })).map((p) => p.id).sort()).toEqual([w.keepPkg.id, w.oldPkg.id].sort());
    expect((await prisma.category.findMany({ select: { id: true } })).map((c) => c.id).sort()).toEqual([w.keepCat.id, w.movingCat.id].sort());
    expect((await prisma.spv.findMany({ select: { id: true } })).map((s) => s.id)).toEqual([w.keepSpv.id]);
    expect((await prisma.category.findUniqueOrThrow({ where: { id: w.movingCat.id } })).spvId).toBe(w.keepSpv.id);
    const moveAudit = await prisma.auditLog.findMany({ where: { action: "category_updated", entityId: w.movingCat.id } });
    expect(moveAudit).toHaveLength(1);
    expect(JSON.parse(moveAudit[0].details as string)).toMatchObject({ spvFrom: w.goneSpv.id, spvTo: w.keepSpv.id });
    expect(await prisma.auditLog.count({ where: { action: "dev_catalog_reset" } })).toBe(1);

    // The investments and everything that hung on them.
    expect((await prisma.investment.findMany({ select: { id: true } })).map((i) => i.id)).toEqual([w.k1.investment.id]);
    expect(await prisma.investmentAllocation.count({ where: { investmentId: { in: [w.o1.investment.id, w.g1.investment.id] } } })).toBe(0);
    expect(await prisma.investment.findUnique({ where: { id: w.d1.id } })).toBeNull();
    expect((await prisma.distribution.findMany({ select: { id: true } })).map((d) => d.id).sort()).toEqual(k1Distributions.map((d) => d.id).sort());
    expect(await prisma.profitPeriod.findUnique({ where: { id: w.keepQ1.periodId } })).toBeNull(); // only O1 earned in it
    expect(await prisma.profitPeriod.findUnique({ where: { id: w.keepQ2.periodId } })).not.toBeNull(); // K1 earned in it too
    expect(await prisma.profitPeriod.findUnique({ where: { id: w.goneQ1.periodId } })).toBeNull();
    expect(await prisma.approvalRequest.count({ where: { entityId: { in: [w.keepQ1.periodId, w.goneQ1.periodId] } } })).toBe(0);
    expect(await prisma.approvalRequest.count({ where: { entityId: w.keepQ2.periodId } })).toBeGreaterThan(0);
    expect(await prisma.site.findUnique({ where: { id: w.goneSite.id } })).toBeNull();
    expect(await prisma.site.findUnique({ where: { id: w.keepSite.id } })).not.toBeNull();
    expect(await prisma.ledgerAccount.count({ where: { ownerType: "category", ownerId: w.goneCat.id } })).toBe(0);

    // The ledger: K1's entries are all still there, and the kept category's stored balance is what its remaining postings say.
    expect(await prisma.ledgerPosting.count({ where: { transaction: { sourceType: "distribution", sourceId: { in: k1Distributions.map((d) => d.id) } } } })).toBe(k1Postings);
    await expectLedgerConsistent();
    const keepCatAccount = await prisma.ledgerAccount.findFirstOrThrow({ where: { ownerType: "category", ownerId: w.keepCat.id, accountType: "category_allocation" } });
    const net = await prisma.ledgerPosting.groupBy({ by: ["direction"], where: { accountId: keepCatAccount.id }, _sum: { amount: true } });
    const debit = net.find((n) => n.direction === "debit")?._sum.amount ?? new Prisma.Decimal(0);
    const credit = net.find((n) => n.direction === "credit")?._sum.amount ?? new Prisma.Decimal(0);
    expect(keepCatAccount.balance.toFixed(2)).toBe(debit.minus(credit).toFixed(2)); // category_allocation is debit-normal

    // Running it again finds nothing more to do.
    const again = await resetToRealCatalog(prisma, w.spec, { apply: false, allowedDatabases: TEST_DB });
    expect(again.removedPackages).toEqual([]);
    expect(again.sets.investments).toBe(0);
  });

  it("refuses, changing nothing, when a category to keep still belongs to an SPV to remove", async () => {
    const w = await buildWorld();
    const before = await count();
    await expect(resetToRealCatalog(prisma, { ...w.spec, move: null }, { apply: true, actorId: w.superAdmin.id, allowedDatabases: TEST_DB })).rejects.toThrow(ResetRefused);
    await expect(resetToRealCatalog(prisma, { ...w.spec, move: null }, { apply: false, allowedDatabases: TEST_DB })).rejects.toThrow(/still belongs to an SPV to remove: Moving Category/);
    expect(await count()).toEqual(before);
  });

  it("refuses when an investment of the protected package would be removed, and when a kept package allocates to a removed category", async () => {
    const w = await buildWorld();
    const before = await count();
    await expect(resetToRealCatalog(prisma, { ...w.spec, protectedPackage: "Keep Package" }, { apply: false, allowedDatabases: TEST_DB })).rejects.toThrow(/investment\(s\) of the protected package/);
    await prisma.packageAllocation.create({ data: { packageId: w.keepPkg.id, categoryId: w.goneCat.id, weight: "0.0000" } });
    await expect(resetToRealCatalog(prisma, w.spec, { apply: false, allowedDatabases: TEST_DB })).rejects.toThrow(/allocation\(s\) of a package to keep name a category to remove/);
    expect((await count()).investments).toBe(before.investments);
  });

  it("refuses to run against a database it was not told it may", async () => {
    const w = await buildWorld();
    await expect(resetToRealCatalog(prisma, w.spec, { apply: false, allowedDatabases: ["bricketx_portal_dev"] })).rejects.toThrow(/is not one this tool may run against/);
  });

  it("clears the project an asset of a kept category stood at, as the foreign key's own rule would", async () => {
    const w = await buildWorld();
    const asset = await prisma.asset.create({ data: { categoryId: w.keepCat.id, currentSiteId: w.goneSite.id, assetCode: "ASSET-RESET-1", type: "equipment" } });
    await resetToRealCatalog(prisma, w.spec, { apply: true, actorId: w.superAdmin.id, allowedDatabases: TEST_DB });
    expect((await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } })).currentSiteId).toBeNull();
  });

  it("rolls everything back when a check fails after the deletes", async () => {
    const w = await buildWorld();
    // A posting of the kept data that breaks the AUM identity already, so the ledger does not reconcile after the cut either.
    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey("reset-test"),
      type: "manual_test",
      sourceType: "manual",
      sourceId: randomUUID(),
      postings: [
        { ownerType: "category", ownerId: w.keepCat.id, accountType: "category_allocation", direction: "debit", amount: "500.00" },
        { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment", direction: "credit", amount: "500.00" },
      ],
    });
    const before = await count();
    await expect(resetToRealCatalog(prisma, w.spec, { apply: false, allowedDatabases: TEST_DB })).rejects.toThrow(ResetVerificationFailed);
    await expect(resetToRealCatalog(prisma, w.spec, { apply: true, actorId: w.superAdmin.id, allowedDatabases: TEST_DB })).rejects.toThrow(/AUM identity/);
    expect(await count()).toEqual(before);
    expect(await prisma.auditLog.count({ where: { action: "dev_catalog_reset" } })).toBe(0);
    await expectLedgerConsistent();
  });
});
