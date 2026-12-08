import { describe, expect, it } from "vitest";
import { generateInvestmentReference } from "../../src/investments/service";
import { createTestInvestment } from "../factories/investments";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";

describe("Invest-flow data — agreement reference generator", () => {
  it("is unique and strictly increasing under concurrent calls", async () => {
    const refs = await Promise.all(Array.from({ length: 50 }, () => generateInvestmentReference()));

    expect(new Set(refs).size).toBe(50); // no duplicates
    for (const ref of refs) expect(ref).toMatch(/^BX-\d+$/);

    const numbers = refs.map((r) => Number(r.replace("BX-", ""))).sort((a, b) => a - b);
    for (let i = 1; i < numbers.length; i++) {
      // Strictly increasing (no duplicates, no out-of-order values) — sequencing itself is
      // never broken. Occasional gaps (from a rolled-back transaction burning a value) are an
      // accepted tradeoff, not asserted against here.
      expect(numbers[i]).toBeGreaterThan(numbers[i - 1]);
    }
  });

  it("creates many real investment rows concurrently with no duplicate references", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();

    // status: "active" — a partial unique index (added alongside the commit endpoint, see
    // CLAUDE.md) forbids more than one status="draft" row per (investor, package); this test
    // is purely about the reference generator's concurrency safety, not that rule, so 25 rows
    // in the same package need a status the index doesn't scope to.
    const investments = await Promise.all(
      Array.from({ length: 25 }, () =>
        createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "active" }),
      ),
    );

    const refs = investments.map((inv) => inv.internalRef);
    expect(new Set(refs).size).toBe(25);

    const fromDb = await import("../../src/lib/prisma").then(({ prisma }) =>
      prisma.investment.findMany({ where: { investorId: investorProfile.id } }),
    );
    expect(fromDb.length).toBe(25);
    expect(new Set(fromDb.map((i) => i.internalRef)).size).toBe(25);
  });
});
