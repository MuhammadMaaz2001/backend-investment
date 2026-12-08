import { PDFPage, type PDFFont } from "pdf-lib";
import { PREVIEW_SAMPLES } from "../../src/esign/templatePreview";

/**
 * Where every string a PDF generator draws ends up on its page, for checking that no text runs into other text or past the column
 * it belongs in. Recorded from pdf-lib's own drawText while the generator runs (the generators are pure functions of their input),
 * with each run's width measured by the font it was drawn with - the same measure the layout used - so a box here is the box
 * the reader sees, give or take the glyphs' own side bearings.
 */

export interface DrawnText {
  /** 0-based page index. */
  page: number;
  text: string;
  x: number;
  /** The baseline. */
  y: number;
  size: number;
  width: number;
  /** The fill colour, as pdf-lib was given it (e.g. `{ type: "RGB", red, green, blue }`). */
  color?: unknown;
}

/** Runs `render` and returns what it drew. Only one render at a time (it patches the prototype). */
export async function recordDrawnText<T>(render: () => Promise<T>): Promise<{ result: T; runs: DrawnText[] }> {
  const original = PDFPage.prototype.drawText;
  const runs: DrawnText[] = [];
  PDFPage.prototype.drawText = function (this: PDFPage, text: string, options: Parameters<PDFPage["drawText"]>[1] = {}) {
    const size = options.size ?? 24;
    const font = options.font as PDFFont;
    runs.push({ page: this.doc.getPages().indexOf(this), text, x: options.x ?? 0, y: options.y ?? 0, size, width: font.widthOfTextAtSize(text, size), color: options.color });
    return original.call(this, text, options);
  };
  try {
    return { result: await render(), runs };
  } finally {
    PDFPage.prototype.drawText = original;
  }
}

// A glyph reaches about 0.75 of the size above its baseline and 0.22 below it (the fonts' cap height and descenders).
const ASCENT = 0.75;
const DESCENT = 0.22;
export const top = (r: DrawnText) => r.y + r.size * ASCENT;
export const bottom = (r: DrawnText) => r.y - r.size * DESCENT;
export const right = (r: DrawnText) => r.x + r.width;

/**
 * Every problem with a page's text, in words (empty = none): a run outside [left, right] or below the footer rule, and any two
 * runs whose glyphs overlap or come closer side by side than `gap` points.
 */
export function layoutProblems(runs: DrawnText[], area: { left: number; right: number; footerRuleY: number; footerBaselineY: number }, gap = 4): string[] {
  const problems: string[] = [];
  const named = (r: DrawnText) => `"${r.text}" (page ${r.page + 1})`;
  for (const r of runs) {
    if (r.x < area.left - 0.01 || right(r) > area.right + 0.01) problems.push(`${named(r)} runs from ${r.x.toFixed(1)} to ${right(r).toFixed(1)}, outside ${area.left}-${area.right.toFixed(1)}`);
    if (r.y !== area.footerBaselineY && bottom(r) < area.footerRuleY) problems.push(`${named(r)} runs below the footer rule`);
  }
  for (let i = 0; i < runs.length; i += 1) {
    for (let j = i + 1; j < runs.length; j += 1) {
      const a = runs[i];
      const b = runs[j];
      if (a.page !== b.page || !(bottom(a) < top(b) && bottom(b) < top(a))) continue;
      if (a.x < right(b) + gap && b.x < right(a) + gap) problems.push(`${named(a)} and ${named(b)} overlap or touch`);
    }
  }
  return problems;
}

/** Text without any whitespace, so a value wrapped over several lines (or split inside a long token) compares equal to itself. */
export const squash = (text: string) => text.replace(/\s+/g, "");

/** The longest realistic values, shared by every document's layout test (the agreement builder's own "long" preview samples, plus the rest). */
export const LONG = {
  name: PREVIEW_SAMPLES.long["investor.fullName"],
  company: PREVIEW_SAMPLES.long["company.name"],
  address: PREVIEW_SAMPLES.long["investor.address"],
  /** Longer than any package name we have, so a real one has room to spare. */
  packageName: "Investment Portal Multi-Asset Fund – Dubai Residential & Commercial Income Series",
  /** Twelve digits before the point. */
  amount: "123456789012.34",
  internalRef: PREVIEW_SAMPLES.long["investment.internalRef"],
  rfid: PREVIEW_SAMPLES.long["investor.rfid"],
  witness: "Mohammed Abdullah Ibrahim Al-Rashidi",
  secondSigner: "Fatima Zahra Abdulrahman Al-Hashimi",
};
