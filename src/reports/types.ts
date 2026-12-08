import type { StatementDocument } from "../statements/pdf";

/** What a generator hands back: sheets of rows (for Excel, or CSV when long) and, for a report that has one, the page of the PDF summary. */

export type CellKind = "text" | "money" | "int" | "date" | "datetime" | "percent";
export type Cell = string | number | Date | null;

export interface Column {
  header: string;
  key: string;
  kind: CellKind;
  width?: number;
}

export interface Sheet {
  name: string;
  columns: Column[];
  rows: Record<string, Cell>[];
  /** A long list of records: written as CSV instead of Excel when it passes the row limit. */
  detail?: boolean;
}

/** The PDF summary as a generator writes it. The issue date and the "Data read at" line are added when the files are written, from the same moment
 * that is stored as the report's `data_as_of`, so a generator never reads a clock of its own for them. */
export type ReportPdf = Omit<StatementDocument, "issuedOn">;

export interface GeneratedReport {
  sheets: Sheet[];
  pdf?: ReportPdf;
}

/** Whole UTC days, both ends included. */
export interface ReportPeriod {
  start: Date;
  end: Date;
}
