import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { createAdmin } from "../factories/users";
import { createDraftPackage } from "../factories/catalog";

// The returns engine's rules the database enforces on its own, whatever wrote the row: the checks and the
// exclusion constraint of migration 20261008100100_returns_engine.

describe("package terms constraints", () => {
  it("a default share outside 0-100, a half-set or reversed range and a bad tier are refused", async () => {
    const pkg = await createDraftPackage();
    await expect(prisma.$executeRaw`UPDATE packages SET default_investor_share_pct = 100.01 WHERE id = ${pkg.id}::uuid`).rejects.toThrow(/packages_default_share_chk/);
    await expect(prisma.$executeRaw`UPDATE packages SET default_investor_share_pct = -1 WHERE id = ${pkg.id}::uuid`).rejects.toThrow(/packages_default_share_chk/);
    await expect(prisma.$executeRaw`UPDATE packages SET roi_min = NULL WHERE id = ${pkg.id}::uuid`).rejects.toThrow(/packages_roi_pair_chk/);
    await expect(prisma.$executeRaw`UPDATE packages SET roi_min = 20, roi_max = 10 WHERE id = ${pkg.id}::uuid`).rejects.toThrow(/packages_roi_pair_chk/);
    await prisma.packageRoiTier.create({ data: { packageId: pkg.id, tenureYears: 1, roiMin: "1", roiMax: "2" } });
    await expect(prisma.packageRoiTier.create({ data: { packageId: pkg.id, tenureYears: 1, roiMin: "1", roiMax: "2" } })).rejects.toThrow(/Unique constraint/);
    await expect(prisma.packageRoiTier.create({ data: { packageId: pkg.id, tenureYears: 2, roiMin: "5", roiMax: "2" } })).rejects.toThrow(/package_roi_tiers_range_chk/);
    await expect(prisma.packageRoiTier.create({ data: { packageId: pkg.id, tenureYears: 0, roiMin: "1", roiMax: "2" } })).rejects.toThrow(/package_roi_tiers_range_chk/);
  });
});

describe("an investment's frozen range", () => {
  it("must be an ordered pair, and once set it can only be read", async () => {
    const pkg = await createDraftPackage();
    const { createApprovedInvestor } = await import("../factories/users");
    const { createTestInvestment } = await import("../factories/investments");
    const { investorProfile } = await createApprovedInvestor();
    const inv = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status: "pending_funding" });
    await prisma.$executeRaw`ALTER TABLE investments DISABLE TRIGGER investments_roi_frozen`;
    await prisma.$executeRaw`UPDATE investments SET roi_min_annual = NULL, roi_max_annual = NULL WHERE id = ${inv.id}::uuid`;
    await prisma.$executeRaw`ALTER TABLE investments ENABLE TRIGGER investments_roi_frozen`;
    await expect(prisma.$executeRaw`UPDATE investments SET roi_min_annual = 5 WHERE id = ${inv.id}::uuid`).rejects.toThrow(/investments_roi_pair_chk/);
    await expect(prisma.$executeRaw`UPDATE investments SET roi_min_annual = 9, roi_max_annual = 8 WHERE id = ${inv.id}::uuid`).rejects.toThrow(/investments_roi_pair_chk/);
    await prisma.$executeRaw`UPDATE investments SET roi_min_annual = 8, roi_max_annual = 9 WHERE id = ${inv.id}::uuid`; // from empty: allowed
    await expect(prisma.$executeRaw`UPDATE investments SET roi_max_annual = 10 WHERE id = ${inv.id}::uuid`).rejects.toThrow(/frozen once set/);
  });
});

describe("profit period constraints", () => {
  it("refuses a rate below -100, a share outside 0-100, an end before the start and a published-less accrual", async () => {
    const pkg = await createDraftPackage();
    const { user } = await createAdmin({ roles: ["admin"] });
    const insert = (over: { start?: string; end?: string; rate?: number; share?: number; accrual?: boolean }) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO profit_periods (id, package_id, period_start, period_end, rate_annual, investor_share_pct, package_default_share_pct, status, created_by, created_at, updated_at, accrual_completed_at)
         VALUES (gen_random_uuid(), '${pkg.id}', '${over.start ?? "2026-01-01"}', '${over.end ?? "2026-03-31"}', ${over.rate ?? 5}, ${over.share ?? 70}, 70, 'draft', '${user.id}', now(), now(), ${over.accrual ? "now()" : "NULL"})`,
      );
    await expect(insert({ rate: -100.0001 })).rejects.toThrow(/profit_periods_rate_chk/);
    await expect(insert({ share: 100.5 })).rejects.toThrow(/profit_periods_(share|reason)_chk/); // outside 0-100 (and no reason either)
    await expect(insert({ share: 60 })).rejects.toThrow(/profit_periods_reason_chk/); // not the default, no reason
    await expect(insert({ start: "2026-04-01", end: "2026-03-31" })).rejects.toThrow(/profit_periods_dates_chk/);
    await expect(insert({ accrual: true })).rejects.toThrow(/profit_periods_accrual_chk/);
    await expect(insert({ rate: -100 })).resolves.toBe(1);
  });

  it("a reversed period no longer holds its days; a pending or published one does", async () => {
    const pkg = await createDraftPackage();
    const { user } = await createAdmin({ roles: ["admin"] });
    const make = (status: string, start: string, end: string) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO profit_periods (id, package_id, period_start, period_end, rate_annual, investor_share_pct, package_default_share_pct, status, created_by, created_at, updated_at)
         VALUES (gen_random_uuid(), '${pkg.id}', '${start}', '${end}', 5, 70, 70, '${status}', '${user.id}', now(), now())`,
      );
    await make("reversed", "2026-01-01", "2026-03-31");
    await expect(make("published", "2026-01-01", "2026-03-31")).resolves.toBe(1);
    await expect(make("pending_approval", "2026-03-31", "2026-04-30")).rejects.toThrow(/profit_periods_no_overlap/);
    await expect(make("draft", "2026-02-01", "2026-02-02")).rejects.toThrow(/profit_periods_no_overlap/);
    await expect(make("draft", "2026-04-01", "2026-04-30")).resolves.toBe(1);
  });
});
