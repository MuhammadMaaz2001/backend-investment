import type ExcelJS from "exceljs";
import { REPORT_MAX_ROWS, REPORT_XLSX_MAX_ROWS } from "../config/constants";
import { longDate } from "../statements/document";
import { renderStatementPdf } from "../statements/pdf";
import type { Cell, Column, GeneratedReport, Sheet } from "./types";
import { BRAND } from "../config/brand";

/**
 * Writes a generated report as files: Excel (every sheet), a PDF summary where the report has one, and a CSV of the detail sheet when it is too long
 * for Excel (the Excel then says so in its place) or holds a text too long for an Excel cell (cut there with a marker, whole in the CSV). Text that a
 * spreadsheet could take for a formula is neutralised with a leading apostrophe, the way the audit-log export does. The workbook's first sheet and the
 * PDF both print "Data read at <time> UTC", from the same moment that is stored as the report's `data_as_of`. A sheet above REPORT_MAX_ROWS is never
 * written: the report fails and the admin is asked for a shorter period.
 */

/** A report too long to make. Final: trying again would read the same rows. */
export class ReportTooLargeError extends Error {
  constructor() {
    super("report too large");
    this.name = "ReportTooLargeError";
  }
}

/** For a generator that can count its rows before reading them (and for the writer, as the backstop). */
export function assertRowCount(count: number): void {
  if (count > REPORT_MAX_ROWS) throw new ReportTooLargeError();
}

/** The most characters Excel holds in one cell. */
export const EXCEL_CELL_MAX = 32_767;
export const CUT_FOR_CSV = "[cut — full text in CSV]";
const CUT_FOR_EXCEL = "[cut — too long for Excel]";

export const dataReadAt = (now: Date) => `Data read at ${now.toISOString().slice(0, 19).replace("T", " ")} UTC`;

export interface ReportFileBytes {
  format: "xlsx" | "pdf" | "csv";
  fileName: string;
  bytes: Buffer;
  rowCount: number | null;
}

const FORMULA_START = /^[=+\-@\t\r]/;
export const neutralise = (value: string) => (FORMULA_START.test(value) ? `'${value}` : value);

const NUMBER_FORMAT: Record<Column["kind"], string | undefined> = {
  text: undefined,
  money: "#,##0.00;[Red]-#,##0.00",
  int: "0",
  date: "yyyy-mm-dd",
  datetime: "yyyy-mm-dd hh:mm",
  percent: "0.00",
};

const cut = (text: string, marker: string) => (text.length <= EXCEL_CELL_MAX ? text : `${text.slice(0, EXCEL_CELL_MAX - marker.length - 1)} ${marker}`);

function excelValue(column: Column, value: Cell, marker: string): string | number | Date | null {
  if (value === null || value === undefined) return null;
  if (column.kind === "text") return cut(neutralise(String(value)), marker);
  return value;
}

const hasTextTooLongForCell = (sheet: Sheet) =>
  sheet.rows.some((row) => sheet.columns.some((c) => c.kind === "text" && row[c.key] !== null && row[c.key] !== undefined && neutralise(String(row[c.key])).length > EXCEL_CELL_MAX));

function worksheetOf(workbook: ExcelJS.Workbook, sheet: Sheet, rows: Sheet["rows"], options: { banner?: string; marker: string }) {
  const ws = workbook.addWorksheet(sheet.name.slice(0, 31));
  ws.columns = sheet.columns.map((c) => ({ header: c.header, key: c.key, width: c.width ?? (c.kind === "text" ? 28 : 18), style: NUMBER_FORMAT[c.kind] ? { numFmt: NUMBER_FORMAT[c.kind] } : {} }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  if (options.banner) {
    const row = ws.addRow([]);
    row.getCell(1).value = options.banner;
    row.getCell(1).numFmt = "@";
    row.font = { italic: true };
  }
  for (const row of rows) ws.addRow(Object.fromEntries(sheet.columns.map((c) => [c.key, excelValue(c, row[c.key] ?? null, options.marker)])));
  return ws;
}

const csvCell = (column: Column, value: Cell): string => {
  if (value === null || value === undefined) return "";
  let text: string;
  if (value instanceof Date) text = column.kind === "date" ? value.toISOString().slice(0, 10) : value.toISOString();
  else if (column.kind === "money") text = Number(value).toFixed(2);
  else text = String(value);
  if (column.kind === "text") text = neutralise(text);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export function toCsv(sheet: Sheet): Buffer {
  const lines = [sheet.columns.map((c) => csvCell({ ...c, kind: "text" }, c.header)).join(",")];
  for (const row of sheet.rows) lines.push(sheet.columns.map((c) => csvCell(c, row[c.key] ?? null)).join(","));
  // UTF-8 with a byte-order mark, so Excel opens names correctly.
  return Buffer.from("﻿" + lines.join("\r\n") + "\r\n", "utf8");
}

export async function buildFiles(baseName: string, generated: GeneratedReport, now: Date): Promise<ReportFileBytes[]> {
  for (const sheet of generated.sheets) assertRowCount(sheet.rows.length);
  // A report has one CSV file at most (one file per format), so one detail sheet at most.
  if (generated.sheets.filter((s) => s.detail).length > 1) throw new Error("A report has at most one detail sheet.");
  const files: ReportFileBytes[] = [];
  const banner = dataReadAt(now);

  const detail = generated.sheets.find((s) => s.detail);
  const tooLong = detail && detail.rows.length > REPORT_XLSX_MAX_ROWS ? detail : undefined;
  const csvSheet = tooLong ?? (detail && hasTextTooLongForCell(detail) ? detail : undefined);
  // Loaded here, not at the top: exceljs takes ~0.5 s to load, and every process that loads the app would pay it.
  const { default: Excel } = await import("exceljs");
  const workbook = new Excel.Workbook();
  workbook.creator = BRAND.name;
  workbook.created = now;
  generated.sheets.forEach((sheet, i) => {
    const options = { banner: i === 0 ? banner : undefined, marker: sheet === csvSheet ? CUT_FOR_CSV : CUT_FOR_EXCEL };
    if (sheet === tooLong) {
      const note = `This list has ${sheet.rows.length} rows, which is too many for Excel. It is in the CSV file of this report.`;
      worksheetOf(workbook, { name: sheet.name, columns: [{ header: "Note", key: "note", kind: "text", width: 90 }], rows: [] }, [{ note }], options);
    } else worksheetOf(workbook, sheet, sheet.rows, options);
  });
  const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
  files.push({ format: "xlsx", fileName: `${baseName}.xlsx`, bytes: xlsx, rowCount: generated.sheets.reduce((n, s) => n + s.rows.length, 0) });

  if (csvSheet) files.push({ format: "csv", fileName: `${baseName}.csv`, bytes: toCsv(csvSheet), rowCount: csvSheet.rows.length });
  if (generated.pdf) {
    const pdf = { ...generated.pdf, issuedOn: longDate(now), details: [{ label: "Data read at", value: banner.slice("Data read at ".length) }, ...generated.pdf.details] };
    files.push({ format: "pdf", fileName: `${baseName}.pdf`, bytes: Buffer.from(await renderStatementPdf(pdf, now)), rowCount: null });
  }
  return files;
}
