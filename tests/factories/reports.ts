import ExcelJS from "exceljs";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { generateReport } from "../../src/reports/service";
import { createAdminWith, type TestAdmin } from "./refunds";

/** Fixtures for the reports (reports/service.ts). */

export const thisMonth = () => new Date().toISOString().slice(0, 7);
export const today = () => new Date().toISOString().slice(0, 10);

export const reportApi = {
  kinds: (admin: { headers: object }) => request(app).get("/admin/reports/kinds").set(admin.headers),
  list: (admin: { headers: object }, query: Record<string, string> = {}) => request(app).get("/admin/reports").query(query).set(admin.headers),
  request: (admin: { headers: object }, body: Record<string, unknown>) => request(app).post("/admin/reports").set(admin.headers).send(body),
  get: (admin: { headers: object }, id: string) => request(app).get(`/admin/reports/${id}`).set(admin.headers),
  download: (admin: { headers: object }, id: string, fileId: string) => request(app).get(`/admin/reports/${id}/files/${fileId}/download`).set(admin.headers),
};

/** Asks for a report as an admin and makes it at once (what the worker does), returning its id. */
export async function madeReport(body: Record<string, unknown>, admin?: TestAdmin): Promise<{ id: string; admin: TestAdmin }> {
  const who = admin ?? (await createAdminWith(["finance_admin"]));
  const res = await reportApi.request(who, body);
  if (res.status !== 202) throw new Error(`report not accepted: ${res.status} ${JSON.stringify(res.body)}`);
  const outcome = await generateReport(res.body.report.id);
  if (outcome !== "ready") throw new Error(`report ${res.body.report.id} was ${outcome}`);
  return { id: res.body.report.id as string, admin: who };
}

export async function workbookOf(reportId: string): Promise<ExcelJS.Workbook> {
  const file = await prisma.reportFile.findFirstOrThrow({ where: { reportId, format: "xlsx" } });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await getObjectBytes(file.fileKey)) as unknown as ArrayBuffer);
  return workbook;
}

/** A sheet as objects keyed by its header row. */
export function sheetRows(workbook: ExcelJS.Workbook, name: string): Record<string, ExcelJS.CellValue>[] {
  const ws = workbook.getWorksheet(name);
  if (!ws) throw new Error(`no sheet "${name}"`);
  const headers = (ws.getRow(1).values as ExcelJS.CellValue[]).slice(1).map(String);
  const out: Record<string, ExcelJS.CellValue>[] = [];
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const values = (row.values as ExcelJS.CellValue[]).slice(1);
    out.push(Object.fromEntries(headers.map((h, i) => [h, values[i] ?? null])));
  });
  return out;
}

/** One figure of a Summary-style sheet, found by its measure text. */
export function figure(workbook: ExcelJS.Workbook, sheet: string, measure: string, column = "Amount (USD)"): number {
  const row = sheetRows(workbook, sheet).find((r) => r["Measure"] === measure);
  if (!row) throw new Error(`no row "${measure}" in ${sheet}`);
  return Number(row[column]);
}

export const sumOf = (rows: Record<string, ExcelJS.CellValue>[], column: string) => Math.round(rows.reduce((t, r) => t + Number(r[column] ?? 0), 0) * 100) / 100;

/** Every text cell of a workbook, for a test that must find (or not find) a string anywhere in it. */
export function allText(workbook: ExcelJS.Workbook): string {
  const parts: string[] = [];
  workbook.eachSheet((ws) => ws.eachRow((row) => row.eachCell((cell) => parts.push(String(cell.value ?? "")))));
  return parts.join("\n");
}
