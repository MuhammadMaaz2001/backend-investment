import { z } from "zod";

/**
 * `esign_fields.position` — normalized, TOP-LEFT-anchored fractions (0-1) of whichever page
 * the field sits on: {xFrac, yFrac} is the box's top-left corner as a fraction of page
 * width/height, {widthFrac, heightFrac} its size the same way.
 *
 * Why this survives different page sizes and zoom levels: a fraction of the page is
 * resolution- and DPI-independent by construction — it means the same thing whether the PDF
 * is A4 or Letter, and whether a viewer renders it at 100% or 400% zoom, because both the
 * numerator (pixel position) and denominator (rendered page size) scale together. A pixel
 * offset or a point coordinate would NOT survive either — a fixed pixel position drifts across
 * zoom levels, and a point coordinate (pdf-lib's own coordinate space) is correct for one page
 * size but wrong for another if the same template is ever reused at a different page size.
 *
 * Why top-left, not pdf-lib's native bottom-left: every browser-based PDF renderer (pdf.js,
 * react-pdf) and the DOM itself use top-left-origin coordinates — Slice 7's drag-and-drop
 * builder will compute a dropped field's position as
 * `(dropX - containerLeft) / containerWidth` against the SAME rendered container regardless of
 * zoom, which is trivially top-left-anchored. Converting that to pdf-lib's bottom-left space
 * happens once, here, at stamp time (positionToPdfBox) — the builder never has to think about
 * it, and neither does a developer hand-configuring fields today (see
 * scripts/dev-esign-template.ts).
 */
export const esignFieldPositionSchema = z.object({
  xFrac: z.number().min(0).max(1),
  yFrac: z.number().min(0).max(1),
  widthFrac: z.number().min(0).max(1),
  heightFrac: z.number().min(0).max(1),
  // Point size for the text pdf-lib draws into this box — irrelevant for signature/checkbox
  // fields, which size themselves to the box.
  fontSizePt: z.number().positive().max(72).optional(),
  // For auto text fields only. Some rows of the agreement print a fixed list of options ("Bronze /
  // Silver / ...", "Quarterly / Half-Yearly / ...") rather than a blank. The agreement's own wording
  // is never covered or replaced, so the value is not drawn at all: the option whose `value` equals
  // it (ignoring case and spacing) gets an outline drawn around its printed word — xFrac/widthFrac
  // are that word's horizontal extent, and the box's own y/height give the row. A value that
  // matches no option draws nothing (the field's value is still recorded on the envelope). What
  // counts as a match is decided by choiceKey in pdf.ts: the whole name, tolerant of case,
  // hyphenation and a leading "the company" — never a name that merely contains an option.
  choices: z
    .array(z.object({ value: z.string().min(1), xFrac: z.number().min(0).max(1), widthFrac: z.number().min(0).max(1) }))
    .optional(),
  // For text fields only. A value too long for one line wraps onto further lines inside the box
  // (first line at the top, the rest below it) instead of shrinking to fit a single line; the box
  // height says how many lines there is room for. It shrinks (never below 6pt) only if the wrapped
  // text would still not fit the box. Use it where the page has free space beneath the row.
  wraps: z.boolean().optional(),
});
export type EsignFieldPosition = z.infer<typeof esignFieldPositionSchema>;

export interface PdfBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Converts a top-left fraction box into pdf-lib's bottom-left-origin point space. */
export function positionToPdfBox(position: EsignFieldPosition, pageWidth: number, pageHeight: number): PdfBox {
  const width = position.widthFrac * pageWidth;
  const height = position.heightFrac * pageHeight;
  const x = position.xFrac * pageWidth;
  const topFromPageTop = position.yFrac * pageHeight;
  const y = pageHeight - topFromPageTop - height;
  return { x, y, width, height };
}
