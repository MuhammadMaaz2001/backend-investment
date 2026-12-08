import ExcelJS from "exceljs";
import { expect } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { env } from "../../src/config/env";
import { extractPdfText } from "./pdfText";

/**
 * Everything a report's stored files say (every Excel cell, the whole CSV, the PDF's text), for a test proving what a report leaves out: the values a
 * test planted (an email, an identity or tax number, a bank detail, a note's text) and anything that looks like an email address, an IBAN or an
 * account number. The support address the PDF prints in its letterhead is the one email allowed.
 */
export async function reportFilesText(reportId: string): Promise<string> {
  const parts: string[] = [];
  for (const file of await prisma.reportFile.findMany({ where: { reportId } })) {
    const bytes = await getObjectBytes(file.fileKey);
    if (file.format === "csv") parts.push(Buffer.from(bytes).toString("utf8"));
    else if (file.format === "pdf") parts.push((await extractPdfText(bytes)).join("\n"));
    else {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(bytes as unknown as ArrayBuffer);
      wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((cell) => parts.push(String(cell.value ?? "")))));
    }
  }
  return parts.join("\n");
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/;
// A run of nine or more digits standing on its own (not inside an id): an account, phone or identity number.
const LONG_NUMBER = /(?<![0-9A-Za-z-])\d{9,}(?![0-9A-Za-z])/;

export async function expectNothingSensitive(reportId: string, planted: (string | null | undefined)[]): Promise<string> {
  const text = await reportFilesText(reportId);
  expect(text.length).toBeGreaterThan(0);
  for (const value of planted) if (value) expect(text, `the report shows "${value}"`).not.toContain(value);
  const emails = (text.match(EMAIL) ?? []).filter((e) => e !== env.SUPPORT_EMAIL);
  expect(emails, "an email address").toEqual([]);
  expect(text.match(IBAN)?.[0] ?? null, "an IBAN").toBeNull();
  expect(text.match(LONG_NUMBER)?.[0] ?? null, "an account, phone or identity number").toBeNull();
  return text;
}
