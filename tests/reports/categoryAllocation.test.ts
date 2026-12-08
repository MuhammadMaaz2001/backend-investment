import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { computeAum } from "../../src/dashboard/aum";
import { extractPdfText } from "../helpers/pdfText";
import { expectNothingSensitive } from "../helpers/reportScan";
import { INVESTOR_BANK } from "../factories/refunds";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { figure, madeReport, sheetRows, thisMonth, workbookOf } from "../factories/reports";

// The category allocation report (Slice 7.6): capital deployed per category from the ledger; current target weights against the investments' own.

describe("the category allocation report", () => {
  it("opening, movements by type and closing per category agree with the ledger; target weights are labelled current; no investor anywhere", async () => {
    const a = await createRealActivatedInvestment({ weights: ["0.6", "0.4"], principal: "100000.00", fullName: "Amara Okafor" });
    const [first, second] = a.categories;
    const { id } = await madeReport({ kind: "category_allocation", month: thisMonth() });
    const wb = await workbookOf(id);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "By category", "By type", "By package", "Movements"]);
    expect((wb.getWorksheet("By category")!.getRow(1).values as unknown[]).slice(1)).toEqual(["Category", "SPV", "Jurisdiction", "Payout cadence", "Active now", "Deployed at the start", "Deployed in the period", "Taken out in the period", "Deployed at the end", "Share of the total at the end %"]);
    expect((wb.getWorksheet("By package")!.getRow(1).values as unknown[]).slice(1)).toEqual(["Package", "Category", "Current target weight %", "Capital locked in the package at the end", "Deployed into the category by the investments' own weights", "Actual weight at the end %"]);

    const aum = await computeAum();
    expect(figure(wb, "Summary", "Capital deployed at the end of the period")).toBe(Number(aum.capitalDeployed.amount));
    expect(figure(wb, "Summary", "Capital deployed at the start of the period")).toBe(0);
    const byCategory = sheetRows(wb, "By category");
    expect(byCategory.find((r) => r.Category === first.name)).toMatchObject({ "Deployed at the end": 60000, "Share of the total at the end %": 60 });
    expect(byCategory.find((r) => r.Category === second.name)).toMatchObject({ "Deployed at the end": 40000, "Share of the total at the end %": 40 });
    expect(sheetRows(wb, "By type").find((r) => r.Category === first.name)).toMatchObject({ "Transaction type": "Investment activation", Deployed: 60000 });
    expect(sheetRows(wb, "By package").find((r) => r.Category === first.name)).toMatchObject({ Package: a.pkg.name, "Current target weight %": 60, "Capital locked in the package at the end": 100000, "Deployed into the category by the investments' own weights": 60000, "Actual weight at the end %": 60 });
    expect(sheetRows(wb, "Movements").length).toBeGreaterThanOrEqual(2);

    // A change of the package's weights changes the target, not what the investment deploys.
    await prisma.packageAllocation.update({ where: { packageId_categoryId: { packageId: a.pkg.id, categoryId: first.id } }, data: { weight: "0.5" } });
    await prisma.packageAllocation.update({ where: { packageId_categoryId: { packageId: a.pkg.id, categoryId: second.id } }, data: { weight: "0.5" } });
    const later = await madeReport({ kind: "category_allocation", month: thisMonth() });
    expect(sheetRows(await workbookOf(later.id), "By package").find((r) => r.Category === first.name)).toMatchObject({ "Current target weight %": 50, "Actual weight at the end %": 60 });

    const pdf = (await extractPdfText(await getObjectBytes((await prisma.reportFile.findFirstOrThrow({ where: { reportId: id, format: "pdf" } })).fileKey))).join("\n");
    expect(pdf).toContain("Category Allocation Report");
    expect(pdf).toContain(first.name);
    expect(pdf).toContain("USD 60,000.00");
    const text = await expectNothingSensitive(id, [INVESTOR_BANK.iban, a.user.email]);
    expect(text).not.toContain("Amara Okafor");
  });

  it("an earlier month shows nothing deployed", async () => {
    await createRealActivatedInvestment({ principal: "100000.00" });
    const { id } = await madeReport({ kind: "category_allocation", from: "2026-01-01", to: "2026-01-31" });
    const wb = await workbookOf(id);
    expect(figure(wb, "Summary", "Capital deployed at the end of the period")).toBe(0);
    expect(sheetRows(wb, "Movements")).toHaveLength(0);
  });
});
