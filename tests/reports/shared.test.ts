import { describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { REPORT_MAX_ROWS } from "../../src/config/constants";
import { REPORT_KINDS, reportKind, type ReportKindDefinition } from "../../src/reports/kinds";
import { CUT_FOR_CSV, EXCEL_CELL_MAX, buildFiles, dataReadAt } from "../../src/reports/files";
import { createMonthlyReports, generateReport } from "../../src/reports/service";
import { longDate } from "../../src/statements/document";
import { extractPdfText } from "../helpers/pdfText";
import { createAdminWith } from "../factories/refunds";
import { activeInvestor } from "../factories/statements";
import { madeReport, reportApi, thisMonth, today, workbookOf } from "../factories/reports";

// What every report kind shares (Slice 7.6): each kind's own roles, the moment the data was read printed on every file, the row ceiling, and a text
// too long for an Excel cell.

describe("each kind has its own roles", () => {
  it("a role outside a kind gets 403 asking for it, naming it in the list, opening it and downloading it, and the list leaves it out", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const made = await madeReport({ kind: "payout", month: thisMonth() }, admin);
    const other = await madeReport({ kind: "commission", month: thisMonth() }, admin);
    const file = await prisma.reportFile.findFirstOrThrow({ where: { reportId: made.id } });

    // For this test only, the payout report is for admins alone (the finance admin still reads the other kinds, so passes the router).
    const def = reportKind("payout") as { -readonly [K in keyof ReportKindDefinition]: ReportKindDefinition[K] };
    const roles = def.roles;
    def.roles = ["admin", "super_admin"];
    try {
      expect((await reportApi.request(finance, { kind: "payout", month: thisMonth() })).status).toBe(403);
      expect((await reportApi.list(finance, { kind: "payout" })).status).toBe(403);
      expect((await reportApi.get(finance, made.id)).status).toBe(403);
      expect((await reportApi.download(finance, made.id, file.id)).status).toBe(403);
      const list = await reportApi.list(finance);
      expect(list.status).toBe(200);
      expect(list.body.reports.map((r: { id: string }) => r.id)).toEqual([other.id]);
      expect(list.body.total).toBe(1);
      expect((await reportApi.kinds(finance)).body.kinds.map((k: { kind: string }) => k.kind)).not.toContain("payout");
      // The admin still has all of it.
      expect((await reportApi.list(admin)).body.total).toBe(2);
      expect((await reportApi.get(admin, made.id)).status).toBe(200);
      expect((await reportApi.download(admin, made.id, file.id)).status).toBe(200);
    } finally {
      def.roles = roles;
    }
    expect((await reportApi.get(finance, made.id)).status).toBe(200);
  });
});

describe("the moment the data was read is printed on every file", () => {
  it("the first sheet and the PDF say 'Data read at <time> UTC', the same moment stored as dataAsOf; the PDF's issue date is that day", async () => {
    await activeInvestor({ principal: "100000.00" });
    const { id } = await madeReport({ kind: "aum", asOf: today() });
    const report = await prisma.report.findUniqueOrThrow({ where: { id } });
    const line = dataReadAt(report.dataAsOf!);
    expect(line).toMatch(/^Data read at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);

    const wb = await workbookOf(id);
    expect(wb.worksheets[0].getRow(2).getCell(1).value).toBe(line);
    const pdfFile = await prisma.reportFile.findFirstOrThrow({ where: { reportId: id, format: "pdf" } });
    const text = (await extractPdfText(await getObjectBytes(pdfFile.fileKey))).join("\n");
    expect(text).toContain("Data read at");
    expect(text).toContain(line.slice("Data read at ".length));
    expect(text).toContain(`Issued ${longDate(report.dataAsOf!)}`);
  });

  it("every kind's workbook carries it, even for an empty month", async () => {
    for (const def of REPORT_KINDS) {
      const body = def.input === "as_of" ? { kind: def.kind, asOf: today() } : { kind: def.kind, month: thisMonth() };
      const { id } = await madeReport(body, await createAdminWith([def.roles[0]]));
      const report = await prisma.report.findUniqueOrThrow({ where: { id } });
      expect((await workbookOf(id)).worksheets[0].getRow(2).getCell(1).value, def.kind).toBe(dataReadAt(report.dataAsOf!));
    }
  });
});

describe("the row ceiling", () => {
  it("a report with more rows than the ceiling fails at once, without retrying, with 'ask for a shorter period'; nothing is stored; the admin is told", async () => {
    const who = await createAdminWith(["finance_admin"]);
    const res = await reportApi.request(who, { kind: "payout", month: thisMonth() });
    const id = res.body.report.id as string;
    const def = reportKind("payout")!;
    // A sparse array: the ceiling is checked on the length, before a row is read.
    const spy = vi.spyOn(def, "generate").mockResolvedValue({ sheets: [{ name: "Paid", detail: true, columns: [{ header: "N", key: "n", kind: "text" }], rows: new Array(REPORT_MAX_ROWS + 1) }] });
    try {
      expect(await generateReport(id)).toBe("failed");
    } finally {
      spy.mockRestore();
    }
    const report = await prisma.report.findUniqueOrThrow({ where: { id } });
    expect(report).toMatchObject({ status: "failed", attempts: 1, errorCode: "REPORT_TOO_LARGE" });
    const view = (await reportApi.get(who, id)).body.report;
    expect(view.error.code).toBe("REPORT_TOO_LARGE");
    expect(view.error.message).toBe("The report would have more than 1,000,000 rows. Ask for a shorter period.");
    expect(view.files).toEqual([]);
    expect(await prisma.reportFile.count({ where: { reportId: id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: who.user.id, type: "reports.failed" } })).toBe(1); // the bell (not emailed)
    expect(JSON.parse((await prisma.auditLog.findFirstOrThrow({ where: { action: "report_failed", entityId: id } })).details!)).toEqual({ kind: "payout", errorCode: "REPORT_TOO_LARGE" });
  });

  it("one row over the ceiling is refused before anything is written", async () => {
    await expect(buildFiles("x", { sheets: [{ name: "S", columns: [], rows: new Array(REPORT_MAX_ROWS + 1) }] }, new Date())).rejects.toThrow("report too large");
    expect(REPORT_MAX_ROWS).toBe(1_000_000);
  });
});

describe("a failed monthly report tells the people who may read that kind", () => {
  it("everyone holding one of the kind's roles, and no one else", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const ids = await createMonthlyReports(new Date());
    const payout = await prisma.report.findFirstOrThrow({ where: { id: { in: ids }, kind: "payout" } });
    const spy = vi.spyOn(reportKind("payout")!, "generate").mockResolvedValue({ sheets: [{ name: "S", columns: [], rows: new Array(REPORT_MAX_ROWS + 1) }] });
    try {
      expect(await generateReport(payout.id)).toBe("failed");
    } finally {
      spy.mockRestore();
    }
    const told = await prisma.notification.findMany({ where: { type: "reports.failed", channel: "in_app" }, select: { userId: true } });
    expect(told.map((n) => n.userId).sort()).toEqual([finance.user.id, admin.user.id].sort());
    expect(told.map((n) => n.userId)).not.toContain(compliance.user.id);
  });
});

describe("a text too long for an Excel cell", () => {
  it("is cut in Excel with a visible marker, and is whole in the CSV the detail sheet then gets", async () => {
    const long = "x".repeat(EXCEL_CELL_MAX + 500);
    const files = await buildFiles(
      "t",
      {
        sheets: [
          { name: "Summary", columns: [{ header: "Measure", key: "m", kind: "text" }], rows: [{ m: "one" }] },
          { name: "Entries", detail: true, columns: [{ header: "Details", key: "d", kind: "text" }], rows: [{ d: "short" }, { d: long }] },
        ],
      },
      new Date(),
    );
    expect(files.map((f) => f.format)).toEqual(["xlsx", "csv"]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(files[0].bytes as unknown as ArrayBuffer);
    const cell = String(wb.getWorksheet("Entries")!.getRow(3).getCell(1).value);
    expect(cell.length).toBeLessThanOrEqual(EXCEL_CELL_MAX);
    expect(cell.endsWith(CUT_FOR_CSV)).toBe(true);
    expect(CUT_FOR_CSV).toBe("[cut — full text in CSV]");
    expect(files[1].bytes.toString("utf8")).toContain(long);
  });

  it("a report without one has no CSV", async () => {
    const files = await buildFiles("t", { sheets: [{ name: "Entries", detail: true, columns: [{ header: "D", key: "d", kind: "text" }], rows: [{ d: "short" }] }] }, new Date());
    expect(files.map((f) => f.format)).toEqual(["xlsx"]);
  });
});
