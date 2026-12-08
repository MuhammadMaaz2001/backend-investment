import { PDFDocument, PDFFont, PDFPage, rgb } from "pdf-lib";
import { FontRequest, PdfFontStyle, PdfFonts, normalizeForPdf } from "../lib/pdfFonts";
import { sizeToFit, wrap } from "../investments/paymentInstructionsPdf";
import { BRAND } from "../config/brand";

// Renders the two investor statements - the payout advice and the account statement - in the same look as the payment
// instructions (investments/paymentInstructionsPdf.ts: logo, gold rule, Source Serif headings, Inter body). A pure
// function of its input: no database, no clock, no environment reads. Every string goes through lib/pdfFonts.ts; a
// caller prints a gap for text it knows cannot be drawn (a name in an unsupported script) and everything else that
// cannot be drawn throws UnsupportedTextError. Nothing here knows any figure of the returns engine: a statement lists
// money that moved and nothing else.

const PAGE_WIDTH = 595.28; // A4
const PAGE_HEIGHT = 841.89;
const MARGIN = 48;
const TOP_MARGIN = 34;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

const GOLD = rgb(0.765, 0.6, 0.404);
const DARK = rgb(0.129, 0.129, 0.129);
const BRAND_GREY = rgb(0.647, 0.678, 0.714);
const CREAM = rgb(0.98, 0.973, 0.961);
const BORDER = rgb(0.898, 0.882, 0.855);
const MUTED = rgb(0.36, 0.39, 0.42);

const BODY: PdfFontStyle = "brandBody";
const BODY_BOLD: PdfFontStyle = "brandBodyBold";
const HEADING: PdfFontStyle = "brandHeading";

const MASTHEAD_HEIGHT = 56;
const MASTHEAD_NAME_SIZE = 18;

export const PAYOUT_ADVICE_TITLE = "Payout Advice";
export const MATURITY_STATEMENT_TITLE = "Maturity Statement";
export const ACCOUNT_STATEMENT_TITLE = "Account Statement";

export interface DetailRow {
  label: string;
  value: string;
  bold?: boolean;
  /** A reference kept for the record rather than read: the value in smaller grey text. */
  fine?: boolean;
}

export interface TableRow {
  cells: string[];
  bold?: boolean;
}

export interface Table {
  heading: string;
  columns: { title: string; width: number; align?: "left" | "right" }[];
  rows: TableRow[];
  emptyText: string;
}

export interface StatementDocument {
  title: string;
  /** Shown under the title, right-aligned in the letterhead. */
  issuedOn: string;
  subject: string;
  intro: string;
  /** "Prepared for" block: investor name, RFID, and so on. */
  details: DetailRow[];
  /** A highlighted figure (the amount a payout advice is for), if any. */
  highlight?: { label: string; value: string; hint?: string };
  /** `amounts`: every value is an amount, printed right-aligned at the right edge as the tables' amounts are. */
  sections: ({ kind: "details"; heading: string; rows: DetailRow[]; amounts?: boolean } | ({ kind: "table" } & Table))[];
  notes: string[];
  supportEmail: string;
}

export async function renderStatementPdf(data: StatementDocument, createdAt: Date): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(data.title);
  doc.setAuthor(BRAND.name);
  doc.setSubject(data.subject);
  doc.setProducer(BRAND.name);
  doc.setCreator(BRAND.name);
  doc.setCreationDate(createdAt);
  doc.setModificationDate(createdAt);

  const fonts = await PdfFonts.create(doc, [BODY, BODY_BOLD, HEADING]);

  const requests: FontRequest[] = [
    { style: HEADING, text: data.title },
    { style: BODY, text: data.issuedOn, label: "Issue date" },
    { style: BODY, text: data.intro },
    { style: BODY, text: data.supportEmail, label: "Contact email" },
    ...data.details.flatMap((r) => [{ style: BODY as PdfFontStyle, text: r.label }, { style: (r.bold ? BODY_BOLD : BODY) as PdfFontStyle, text: r.value, label: r.label }]),
    ...(data.highlight ? [{ style: HEADING as PdfFontStyle, text: data.highlight.value, label: data.highlight.label }, ...(data.highlight.hint ? [{ style: BODY as PdfFontStyle, text: data.highlight.hint }] : [])] : []),
    ...data.notes.map((text) => ({ style: BODY as PdfFontStyle, text, label: "Notes" })),
    ...data.sections.flatMap((s) =>
      s.kind === "details"
        ? s.rows.flatMap((r) => [{ style: BODY as PdfFontStyle, text: r.label }, { style: (r.bold ? BODY_BOLD : BODY) as PdfFontStyle, text: r.value, label: r.label }])
        : [...s.columns.map((c) => ({ style: BODY_BOLD as PdfFontStyle, text: c.title })), ...s.rows.flatMap((row) => row.cells.map((text) => ({ style: (row.bold ? BODY_BOLD : BODY) as PdfFontStyle, text, label: s.heading })))],
    ),
  ];
  await fonts.prepare(requests);

  const fit = (style: PdfFontStyle, text: string) => {
    const t = normalizeForPdf(text);
    return { text: t, font: fonts.fontFor(style, t) };
  };

  let page!: PDFPage;
  let y = 0;
  const pages: PDFPage[] = [];

  const startPage = () => {
    page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    pages.push(page);
    const name = fit(HEADING, BRAND.name);
    page.drawText(name.text, { x: MARGIN, y: PAGE_HEIGHT - TOP_MARGIN - 34, size: MASTHEAD_NAME_SIZE, font: name.font, color: DARK });
    const title = fit(HEADING, data.title);
    const titleSize = sizeToFit(title.font, title.text, 24, CONTENT_WIDTH - name.font.widthOfTextAtSize(name.text, MASTHEAD_NAME_SIZE) - 24);
    page.drawText(title.text, { x: PAGE_WIDTH - MARGIN - title.font.widthOfTextAtSize(title.text, titleSize), y: PAGE_HEIGHT - TOP_MARGIN - 30, size: titleSize, font: title.font, color: DARK });
    const issued = fit(BODY, `Issued ${data.issuedOn}`);
    page.drawText(issued.text, { x: PAGE_WIDTH - MARGIN - issued.font.widthOfTextAtSize(issued.text, 9.5), y: PAGE_HEIGHT - TOP_MARGIN - 48, size: 9.5, font: issued.font, color: MUTED });
    const ruleY = PAGE_HEIGHT - TOP_MARGIN - MASTHEAD_HEIGHT - 12;
    page.drawRectangle({ x: MARGIN, y: ruleY - 1.5, width: CONTENT_WIDTH, height: 1.5, color: GOLD });
    y = ruleY - 20;
  };

  const ensureSpace = (needed: number) => {
    if (y - needed < MARGIN + 18) startPage();
  };

  const drawLines = (lines: string[], font: PDFFont, size: number, color = DARK, x = MARGIN, lineHeight = size * 1.4) => {
    for (const line of lines) {
      ensureSpace(lineHeight);
      page.drawText(line, { x, y: y - size, size, font, color });
      y -= lineHeight;
    }
  };

  const paragraph = (text: string, style: PdfFontStyle, size: number, color = DARK, maxWidth = CONTENT_WIDTH, x = MARGIN) => {
    const f = fit(style, text);
    drawLines(wrap(f.font, f.text, size, maxWidth), f.font, size, color, x);
  };

  // `keepWith`: the height of what must follow on the same page (a table's header and first row), so a heading never ends a page alone.
  const sectionHeading = (text: string, keepWith = 0) => {
    ensureSpace(44 + keepWith);
    y -= 8;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_WIDTH - MARGIN, y }, thickness: 0.75, color: BORDER });
    const h = fit(HEADING, text);
    page.drawText(h.text, { x: MARGIN, y: y - 17, size: 13, font: h.font, color: DARK });
    y -= 26;
  };

  // Label-value rows. The label wraps inside its own column and the value inside its own, so neither ever runs into the other. In a
  // block of amounts the amounts sit right-aligned at the right edge in a column as wide as the widest of them, and the labels have the
  // rest of the width.
  const LABEL_WIDTH = 160;
  const COLUMN_GAP = 12;
  const detailRows = (rows: DetailRow[], amounts = false) => {
    const values = rows.map((r) => ({ ...fit(r.bold ? BODY_BOLD : BODY, r.value), size: r.fine ? 9 : 10.5, lineHeight: r.fine ? 12 : 14.5, color: r.fine ? MUTED : DARK }));
    const valueWidth = amounts ? Math.min(Math.max(0, ...values.map((v) => v.font.widthOfTextAtSize(v.text, v.size))), CONTENT_WIDTH - LABEL_WIDTH) : CONTENT_WIDTH - LABEL_WIDTH;
    const labelWidth = (amounts ? CONTENT_WIDTH - valueWidth : LABEL_WIDTH) - COLUMN_GAP;
    rows.forEach((r, i) => {
      const l = fit(BODY, r.label);
      const v = values[i];
      const labelLines = wrap(l.font, l.text, 9, labelWidth);
      const valueLines = wrap(v.font, v.text, v.size, valueWidth);
      const height = Math.max(labelLines.length * 12, valueLines.length * v.lineHeight);
      ensureSpace(height + 4);
      labelLines.forEach((line, n) => page.drawText(line, { x: MARGIN, y: y - 11 - n * 12, size: 9, font: l.font, color: MUTED }));
      valueLines.forEach((line, n) => {
        const x = amounts ? PAGE_WIDTH - MARGIN - v.font.widthOfTextAtSize(line, v.size) : MARGIN + LABEL_WIDTH;
        page.drawText(line, { x, y: y - 11 - n * v.lineHeight, size: v.size, font: v.font, color: v.color });
      });
      y -= height + 2.5;
    });
  };

  const drawTable = (table: Table) => {
    const total = table.columns.reduce((t, c) => t + c.width, 0);
    const scale = CONTENT_WIDTH / total;
    const widths = table.columns.map((c) => c.width * scale);
    const xs = widths.map((_, i) => MARGIN + widths.slice(0, i).reduce((t, w) => t + w, 0));
    const SIZE = 9;
    const titles = table.columns.map((c, i) => {
      const t = fit(BODY_BOLD, c.title);
      return { t, lines: wrap(t.font, t.text, SIZE, widths[i] - 12) };
    });
    const extraHeaderLines = Math.max(...titles.map((c) => c.lines.length)) - 1;
    const header = () => {
      ensureSpace(24 + extraHeaderLines * 11);
      page.drawRectangle({ x: MARGIN, y: y - 17 - extraHeaderLines * 11, width: CONTENT_WIDTH, height: 18 + extraHeaderLines * 11, color: CREAM });
      titles.forEach(({ t, lines }, i) => {
        lines.forEach((line, n) => {
          const x = table.columns[i].align === "right" ? xs[i] + widths[i] - 6 - t.font.widthOfTextAtSize(line, SIZE) : xs[i] + 6;
          page.drawText(line, { x, y: y - 12 - n * 11, size: SIZE, font: t.font, color: MUTED });
        });
      });
      y -= 20 + extraHeaderLines * 11;
    };
    header();
    if (table.rows.length === 0) {
      paragraph(table.emptyText, BODY, 9.5, MUTED);
      return;
    }
    for (const r of table.rows) {
      const cells = r.cells.map((text, i) => {
        const f = fit(r.bold ? BODY_BOLD : BODY, text);
        return { f, lines: wrap(f.font, f.text, SIZE, widths[i] - 12) };
      });
      const height = Math.max(...cells.map((c) => c.lines.length)) * 12 + 6;
      if (y - height < MARGIN + 18) {
        startPage();
        header();
      }
      cells.forEach((c, i) => {
        c.lines.forEach((line, n) => {
          const x = table.columns[i].align === "right" ? xs[i] + widths[i] - 6 - c.f.font.widthOfTextAtSize(line, SIZE) : xs[i] + 6;
          page.drawText(line, { x, y: y - 10 - n * 12, size: SIZE, font: c.f.font, color: DARK });
        });
      });
      y -= height;
      page.drawLine({ start: { x: MARGIN, y: y + 2 }, end: { x: PAGE_WIDTH - MARGIN, y: y + 2 }, thickness: 0.5, color: BORDER });
    }
  };

  startPage();
  paragraph(data.intro, BODY, 9.5, MUTED);

  sectionHeading("Prepared for");
  detailRows(data.details);

  if (data.highlight) {
    y -= 8;
    const boxHeight = 74;
    // Each line of the panel is one line inside it: a figure too wide for the panel is set smaller, never run past its edge.
    const inside = CONTENT_WIDTH - 40;
    ensureSpace(boxHeight + 12);
    page.drawRectangle({ x: MARGIN, y: y - boxHeight, width: CONTENT_WIDTH, height: boxHeight, color: CREAM, borderColor: GOLD, borderWidth: 1 });
    page.drawRectangle({ x: MARGIN, y: y - boxHeight, width: 5, height: boxHeight, color: GOLD });
    const label = fit(BODY_BOLD, data.highlight.label.toUpperCase());
    page.drawText(label.text, { x: MARGIN + 20, y: y - 22, size: sizeToFit(label.font, label.text, 8.5, inside), font: label.font, color: MUTED });
    const value = fit(HEADING, data.highlight.value);
    page.drawText(value.text, { x: MARGIN + 20, y: y - 50, size: sizeToFit(value.font, value.text, 28, inside), font: value.font, color: DARK });
    if (data.highlight.hint) {
      const hint = fit(BODY, data.highlight.hint);
      page.drawText(hint.text, { x: MARGIN + 20, y: y - 65, size: sizeToFit(hint.font, hint.text, 9, inside), font: hint.font, color: MUTED });
    }
    y -= boxHeight + 6;
  }

  for (const section of data.sections) {
    sectionHeading(section.heading, section.kind === "table" ? 50 : 0);
    if (section.kind === "details") detailRows(section.rows, section.amounts);
    else drawTable(section);
  }

  if (data.notes.length > 0) {
    sectionHeading("Please note");
    for (const note of data.notes) {
      const n = fit(BODY, note);
      const lines = wrap(n.font, n.text, 9.5, CONTENT_WIDTH - 14);
      ensureSpace(lines.length * 13 + 6);
      page.drawRectangle({ x: MARGIN, y: y - 8, width: 4, height: 4, color: GOLD });
      drawLines(lines, n.font, 9.5, DARK, MARGIN + 14, 13);
      y -= 5;
    }
  }

  const total = pages.length;
  const contact = fit(BODY, `Questions? Contact us at ${data.supportEmail}`);
  const brand = fit(BODY_BOLD, BRAND.name);
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: MARGIN, y: MARGIN }, end: { x: PAGE_WIDTH - MARGIN, y: MARGIN }, thickness: 0.75, color: BRAND_GREY });
    p.drawText(contact.text, { x: MARGIN, y: MARGIN - 14, size: 8.5, font: contact.font, color: MUTED });
    const brandWidth = brand.font.widthOfTextAtSize(brand.text, 9);
    p.drawText(brand.text, { x: PAGE_WIDTH - MARGIN - brandWidth, y: MARGIN - 14, size: 9, font: brand.font, color: DARK });
    if (total > 1) {
      const pageLabel = fit(BODY, `Page ${i + 1} of ${total}`);
      p.drawText(pageLabel.text, { x: PAGE_WIDTH - MARGIN - brandWidth - 16 - pageLabel.font.widthOfTextAtSize(pageLabel.text, 8.5), y: MARGIN - 14, size: 8.5, font: pageLabel.font, color: MUTED });
    }
  });

  return doc.save();
}
