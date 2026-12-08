import { describe, expect, it } from "vitest";
import { Prisma } from "../../src/generated/prisma/client";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { computeAum } from "../../src/dashboard/aum";
import { realisedAnnualReturn } from "../../src/reports/generators/packagePerformance";
import { extractPdfText } from "../helpers/pdfText";
import { expectNothingSensitive } from "../helpers/reportScan";
import { INVESTOR_BANK } from "../factories/refunds";
import { dueQuarterScenario } from "../factories/payouts";
import { activeInvestor } from "../factories/statements";
import { figure, madeReport, sheetRows, thisMonth, workbookOf } from "../factories/reports";

// The package performance report (Slice 7.6): per package, from the ledger and the profit periods ending in the period; the gross rate in Excel only.

const pdfTextOf = async (reportId: string) => (await extractPdfText(await getObjectBytes((await prisma.reportFile.findFirstOrThrow({ where: { reportId, format: "pdf" } })).fileKey))).join("\n");

describe("the package performance report", () => {
  it("per package: what the profit periods ending in the period produced and the realised annual return; the gross rate in the Excel, never in the PDF", async () => {
    const s = await dueQuarterScenario({ principal: "100000.00", rate: "22" }); // Q1 2026 published and accrued
    const dist = await prisma.distribution.findFirstOrThrow({ where: { investmentId: s.investor.investment.id } });
    const expected = realisedAnnualReturn(dist.creditedAmount, dist.capitalBase.times(dist.daysActive))!;
    expect(expected).toBe(Number(dist.creditedAmount.div(dist.capitalBase.times(dist.daysActive)).times(36500).toFixed(2)));

    const { id } = await madeReport({ kind: "package_performance", from: "2026-01-01", to: "2026-03-31" });
    const wb = await workbookOf(id);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "By package", "Profit periods", "Investments"]);
    expect((wb.getWorksheet("By package")!.getRow(1).values as unknown[]).slice(1)).toEqual([
      "Package", "Status now", "Tenure", "Minimum investment", "Annual return range now", "Default investor share %", "Active at the start", "Active at the end",
      "Activated in the period", "Capital activated", "Matured in the period", "Exited early in the period", "Principal unlocked", "Capital locked at the start",
      "Capital locked at the end", "Profit periods ending in the period", "Gross profit", "Credited to investors", "Company's share", "Profit buffer, net",
      "Company advance, net", "Payouts paid (net)", "Realised annual return to investors %", "Days not yet covered by a profit period",
    ]);
    const pkg = sheetRows(wb, "By package").find((r) => r.Package === s.pkg.name)!;
    expect(pkg).toMatchObject({ "Profit periods ending in the period": 1, "Days not yet covered by a profit period": 0 });
    expect(Number(pkg["Credited to investors"])).toBe(Number(dist.creditedAmount));
    expect(Number(pkg["Gross profit"])).toBe(Number(dist.grossAmount));
    expect(Number(pkg["Company's share"])).toBe(Number(dist.bricketxShare));
    expect(Number(pkg["Realised annual return to investors %"])).toBe(expected);
    expect(sheetRows(wb, "Profit periods")).toEqual([expect.objectContaining({ Package: s.pkg.name, "Gross profit rate (annual) %": 22, "Status now": "Published" })]);
    const investments = sheetRows(wb, "Investments");
    expect(investments).toEqual([expect.objectContaining({ Investment: s.investor.investment.internalRef, Investor: "Amara Okafor" })]);
    expect(Number(investments[0]["Credited for periods ending in the period"])).toBe(Number(dist.creditedAmount));

    const pdf = await pdfTextOf(id);
    expect(pdf).toContain("Package Performance Report");
    expect(pdf).toContain(s.pkg.name);
    expect(pdf).toContain(`${expected.toFixed(2)}% a year`);
    expect(pdf).not.toMatch(/gross/i);
    expect(pdf).not.toContain("22.00%");
    expect(pdf).not.toContain("Amara Okafor");

    await expectNothingSensitive(id, [INVESTOR_BANK.iban, s.investor.user.email]);
    // A quarter without a published period has its days uncovered.
    const q2 = await madeReport({ kind: "package_performance", from: "2026-04-01", to: "2026-04-30" });
    expect(sheetRows(await workbookOf(q2.id), "By package").find((r) => r.Package === s.pkg.name)!["Days not yet covered by a profit period"]).toBe(30);
  });

  it("capital locked at the end is the ledger's, and an activation this month counts", async () => {
    await activeInvestor({ principal: "250000.00" });
    const { id } = await madeReport({ kind: "package_performance", month: thisMonth() });
    const wb = await workbookOf(id);
    expect(figure(wb, "Summary", "Capital locked at the end of the period")).toBe(Number((await computeAum()).capitalLocked.amount));
    expect(figure(wb, "Summary", "Capital activated in the period")).toBe(250000);
    expect(new Prisma.Decimal(figure(wb, "Summary", "Capital locked at the start of the period")).isZero()).toBe(true);
  });
});
