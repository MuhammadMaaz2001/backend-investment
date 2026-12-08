import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { CUT_FOR_CSV, EXCEL_CELL_MAX } from "../../src/reports/files";
import { expectNothingSensitive } from "../helpers/reportScan";
import { createAdminWith } from "../factories/refunds";
import { figure, madeReport, reportApi, sheetRows, thisMonth, workbookOf } from "../factories/reports";

// The audit log export (Slice 7.6): admin and super admin, on demand; details masked as the viewer masks them; no email; a long detail cut in Excel only.

const entry = (actor: string | null, action: string, details: unknown, createdAt = new Date()) =>
  prisma.auditLog.create({ data: { actor, action, entity: "investor", entityId: "00000000-0000-4000-8000-000000000001", details: JSON.stringify(details), ip: "203.0.113.9", createdAt } });

describe("the audit log export", () => {
  it("admin and super admin only: finance admin and compliance admin get 403 asking for, listing, opening or downloading it", async () => {
    const admin = await createAdminWith(["admin"]);
    const sa = await createAdminWith(["super_admin"]);
    const { id } = await madeReport({ kind: "audit_log_export", month: thisMonth() }, admin);
    const file = await prisma.reportFile.findFirstOrThrow({ where: { reportId: id } });
    expect((await reportApi.get(sa, id)).status).toBe(200);
    expect((await reportApi.download(sa, id, file.id)).status).toBe(200);
    for (const role of ["finance_admin", "compliance_admin"]) {
      const who = await createAdminWith([role]);
      expect((await reportApi.request(who, { kind: "audit_log_export", month: thisMonth() })).status, role).toBe(403);
      expect((await reportApi.list(who, { kind: "audit_log_export" })).status, role).toBe(403);
      expect((await reportApi.get(who, id)).status, role).toBe(403);
      expect((await reportApi.download(who, id, file.id)).status, role).toBe(403);
    }
  });

  it("every entry of the period, oldest first, named by id and name, details masked; a details text too long for a cell is cut in Excel and whole in the CSV", async () => {
    const admin = await createAdminWith(["admin"]);
    await prisma.user.update({ where: { id: admin.user.id }, data: { displayName: "Aisha Admin" } });
    await entry(admin.user.id, "bank_details_changed", { iban: "GB29NWBK60161331926819", accountNumber: "31926819", identityDocumentNumber: "P98765432", password: "hunter2-secret", note: "fine" });
    await entry(null, "too_old", { x: 1 }, new Date("2026-01-15T00:00:00Z"));
    const long = Array.from({ length: 30 }, (_, i) => `${i}-${"y".repeat(1500)}`);
    await entry(admin.user.id, "agreement_corrected", { items: long });

    const { id } = await madeReport({ kind: "audit_log_export", month: thisMonth() }, admin);
    const files = await prisma.reportFile.findMany({ where: { reportId: id } });
    expect(files.map((f) => f.format).sort()).toEqual(["csv", "xlsx"]); // the long detail forces the CSV
    const wb = await workbookOf(id);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "By action", "By actor", "Entries"]);
    expect((wb.getWorksheet("Entries")!.getRow(1).values as unknown[]).slice(1)).toEqual(["Time", "Entry", "Actor", "Actor name", "Action", "Entity", "Entity id", "IP", "Details", "Details masked"]);

    const rows = sheetRows(wb, "Entries");
    expect(rows.map((r) => r.Action)).not.toContain("too_old");
    expect(rows[0].Action).toBe("bank_details_changed"); // oldest first
    const bank = rows[0];
    expect(bank).toMatchObject({ Actor: admin.user.id, "Actor name": "Aisha Admin", IP: "203.0.113.9", "Details masked": "Yes" });
    expect(String(bank.Details)).toContain("••••6819");
    expect(String(bank.Details)).toContain("[hidden]");
    // The report's own request is in the log too, and counted.
    expect(rows.map((r) => r.Action)).toContain("report_requested");
    expect(figure(wb, "Summary", `Entries written ${thisMonth()}-01 to ${new Date(Date.UTC(Number(thisMonth().slice(0, 4)), Number(thisMonth().slice(5)), 0)).toISOString().slice(0, 10)} (UTC)`, "Count")).toBe(rows.length);

    const cut = String(rows.find((r) => r.Action === "agreement_corrected")!.Details);
    expect(cut.length).toBeLessThanOrEqual(EXCEL_CELL_MAX);
    expect(cut.endsWith(CUT_FOR_CSV)).toBe(true);
    const csv = Buffer.from(await getObjectBytes(files.find((f) => f.format === "csv")!.fileKey)).toString("utf8");
    expect(csv).toContain(`29-${"y".repeat(1500)}`); // whole in the CSV
    const xlsxBytes = await getObjectBytes(files.find((f) => f.format === "xlsx")!.fileKey);
    const reread = new ExcelJS.Workbook();
    await reread.xlsx.load(xlsxBytes as unknown as ArrayBuffer);
    expect(reread.getWorksheet("Entries")).toBeDefined();

    await expectNothingSensitive(id, ["GB29NWBK60161331926819", "31926819", "P98765432", "hunter2-secret", admin.user.email]);
  });
});
