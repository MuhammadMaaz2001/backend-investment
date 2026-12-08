import { prisma } from "../lib/prisma";
import { resolveRoiRange } from "./terms";

// Gives every signed investment that has no frozen ROI range the one its package gives it today: a fixed
// package's range, or a dynamic package's tier for the tenure the investor chose. Idempotent and re-runnable
// (run it again once tiers are entered). It NEVER guesses: an investment it cannot settle is left empty and
// reported with the reason, for a super admin to supply (POST /admin/investments/:id/roi-range). The
// migration already did the deterministic part for fixed-tenure packages.

export interface RoiBackfillReport {
  filled: number;
  unresolved: { internalRef: string; status: string; packageName: string; reason: string }[];
}

export async function backfillRoiRanges(): Promise<RoiBackfillReport> {
  const rows = await prisma.investment.findMany({
    where: { status: { not: "draft" }, roiMinAnnual: null },
    orderBy: { createdAt: "asc" },
    include: { package: true },
  });
  const report: RoiBackfillReport = { filled: 0, unresolved: [] };
  for (const inv of rows) {
    const range = await resolveRoiRange(prisma, inv.package, inv.chosenTenureYears);
    if (!range) {
      report.unresolved.push({
        internalRef: inv.internalRef,
        status: inv.status,
        packageName: inv.package.name,
        reason: inv.package.isDynamic
          ? inv.chosenTenureYears == null
            ? "no tenure was chosen"
            : `the package has no range for ${inv.chosenTenureYears} years`
          : "the package has no ROI range",
      });
      continue;
    }
    // Only while still empty: the database refuses to change a range once set, and neither do we.
    const done = await prisma.investment.updateMany({ where: { id: inv.id, roiMinAnnual: null }, data: { roiMinAnnual: range.min, roiMaxAnnual: range.max } });
    report.filled += done.count;
  }
  return report;
}
