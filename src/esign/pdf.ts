import { createHash } from "crypto";
import { PDFDocument, PDFFont, PDFPage, rgb } from "pdf-lib";
import { FontRequest, PdfFonts, normalizeForPdf } from "../lib/pdfFonts";
import { BRAND } from "../config/brand";
import { EsignFieldPosition, PdfBox, positionToPdfBox } from "./fieldPosition";

/**
 * PDF library choice: pdf-lib. Pure TypeScript/JavaScript, no native bindings, works fully
 * offline (loads/fills/saves entirely in-process — nothing is ever sent to an external
 * service), and is the standard well-maintained choice for exactly this job (load an existing
 * PDF, draw text/images onto it, save new bytes) in the Node ecosystem. Its only runtime
 * dependencies are @pdf-lib/standard-fonts, @pdf-lib/upng and pako (a pure-JS zlib) — no
 * native compilation, no external service calls, matching the task's explicit requirement.
 *
 * Fonts: lib/pdfFonts.ts (shared with the payment instructions document). Plain Latin-1 text is
 * drawn with the standard PDF fonts exactly as it always was; other Latin letters (ş, İ, ł, ...)
 * use an embedded subset of Noto Sans; any other script (Arabic, Urdu, ...) makes stampFields
 * throw UnsupportedTextError BEFORE drawing anything — this is a legal document, so a name is
 * never silently printed as question marks. The e-sign service turns that into a clear refusal.
 */

export type FieldRender =
  // `label` is what the person would call this field — used only to name it in a refusal.
  | { kind: "text"; page: number; position: EsignFieldPosition; text: string; label?: string }
  | { kind: "checkbox"; page: number; position: EsignFieldPosition; checked: boolean }
  | {
      kind: "signature";
      page: number;
      position: EsignFieldPosition;
      label?: string;
      method: "drawn" | "typed";
      // drawn: the raw uploaded PNG bytes. typed: the raw typed name/initials — pdf-lib draws
      // this as real vector text (see the module header + CLAUDE.md's "typed signature
      // rendering" note for why: no rasterization dependency needed, and vector text is
      // crisper than importing a raster on the actual legal document).
      imageBytes?: Uint8Array;
      typedText?: string;
    };

// The size merged values are printed at. The agreement's own body text is 10pt (its form rows
// are 12pt), so a value reads as part of the document rather than as fine print. It used to be
// 65% of the box height — 7.8pt in the real template's 12pt boxes.
export const AGREEMENT_TEXT_SIZE_PT = 10;

function shrinkToFit(font: PDFFont, text: string, maxWidth: number, startSize: number, minSize = 6): number {
  let size = startSize;
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxWidth) {
    size -= 0.5;
  }
  return size;
}

function truncateToFit(font: PDFFont, text: string, maxWidth: number, size: number): string {
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;
  let display = text;
  while (display.length > 1 && font.widthOfTextAtSize(display + "…", size) > maxWidth) {
    display = display.slice(0, -1);
  }
  return display.length > 0 ? `${display}…` : display;
}

const LINE_SPACING = 1.25;
// The height one line of a value needs — the agreement's form rows are 12pt tall.
const ROW_HEIGHT_PT = 12;

// Splits one unbreakable run that is wider than a line (an IBAN, an address with no spaces) by
// characters, so nothing is ever cut.
function breakLongToken(font: PDFFont, token: string, maxWidth: number, size: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const ch of token) {
    if (current && font.widthOfTextAtSize(current + ch, size) > maxWidth) {
      parts.push(current);
      current = ch;
    } else current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * Greedy word wrap. A value written as "a — b — c" (the bank account summary) prefers to break
 * between those parts, so a label such as "IBAN" is never parted from its number; any part still
 * wider than a line is then wrapped by words, and a single word wider than a line by characters.
 */
export function wrapText(font: PDFFont, text: string, maxWidth: number, size: number): string[] {
  const width = (t: string) => font.widthOfTextAtSize(t, size);
  const units = text.includes(" — ") ? text.split(" — ").map((u, i, all) => (i < all.length - 1 ? `${u} —` : u)) : [text];
  const lines: string[] = [];
  let line = "";
  const push = (piece: string) => {
    const candidate = line ? `${line} ${piece}` : piece;
    if (width(candidate) <= maxWidth) line = candidate;
    else {
      if (line) lines.push(line);
      line = piece;
    }
  };
  for (const unit of units) {
    if (width(line ? `${line} ${unit}` : unit) <= maxWidth) {
      line = line ? `${line} ${unit}` : unit;
      continue;
    }
    if (line && width(unit) <= maxWidth) {
      lines.push(line);
      line = unit;
      continue;
    }
    for (const word of unit.split(" ")) {
      if (width(word) <= maxWidth) push(word);
      else {
        const pieces = breakLongToken(font, word, maxWidth, size);
        for (const piece of pieces.slice(0, -1)) {
          if (line) lines.push(line);
          line = "";
          lines.push(piece);
        }
        push(pieces[pieces.length - 1]);
      }
    }
  }
  if (line) lines.push(line);
  return lines;
}

function drawWrappedText(page: PDFPage, text: string, box: PdfBox, font: PDFFont, maxFontSize: number) {
  const maxWidth = Math.max(box.width - 2, 1);
  const top = box.y + box.height;
  let size = maxFontSize;
  let lines = wrapText(font, text, maxWidth, size);
  const fits = (n: number, s: number) => ROW_HEIGHT_PT + (n - 1) * s * LINE_SPACING <= box.height + 0.01;
  while (size > 6 && !fits(lines.length, size)) {
    size -= 0.5;
    lines = wrapText(font, text, maxWidth, size);
  }
  // Only past the minimum size does text that still doesn't fit get cut, with an ellipsis.
  let capacity = lines.length;
  while (capacity > 1 && !fits(capacity, size)) capacity--;
  if (capacity < lines.length) {
    lines = [...lines.slice(0, capacity - 1), truncateToFit(font, lines.slice(capacity - 1).join(" "), maxWidth, size)];
  }
  // The first line sits exactly where a single-line value in a one-row box would.
  const firstBaseline = top - ROW_HEIGHT_PT + Math.max(0, (ROW_HEIGHT_PT - size) / 2) + size * 0.15;
  lines.forEach((l, i) => {
    page.drawText(l, { x: box.x + 1, y: firstBaseline - i * size * LINE_SPACING, size, font, color: rgb(0.05, 0.05, 0.15) });
  });
}

// A one-row box a little taller than the row (a long address in its blank) can hold two lines of
// a smaller size: the lower one written on the box's bottom edge (the blank's own line, as by
// hand), the upper one 1.1 sizes above it, whose capitals reach 0.72 of the size higher.
const GLYPH_ASCENT = 0.72;
const TWO_LINE_PITCH = 1.1;

function twoLineFit(font: PDFFont, text: string, box: PdfBox, maxFontSize: number): { size: number; lines: string[] } | undefined {
  const maxWidth = Math.max(box.width - 2, 1);
  for (let size = maxFontSize; size >= 6; size -= 0.5) {
    if (size * (TWO_LINE_PITCH + GLYPH_ASCENT) > box.height + 0.01) continue;
    const lines = wrapText(font, text, maxWidth, size);
    if (lines.length <= 2) return { size, lines };
  }
  return undefined;
}

function drawFittedText(page: PDFPage, text: string, box: PdfBox, font: PDFFont, maxFontSize: number, wraps = false) {
  if (!text) return;
  if (wraps) return drawWrappedText(page, text, box, font, maxFontSize);
  const size = shrinkToFit(font, text, Math.max(box.width - 2, 1), maxFontSize);
  // Two lines only when they print the value larger than one line can, or whole where one line would be cut.
  const two = twoLineFit(font, text, box, maxFontSize);
  if (two && two.lines.length === 2 && (two.size > size || font.widthOfTextAtSize(text, size) > Math.max(box.width - 2, 1))) {
    two.lines.forEach((l, i) => {
      page.drawText(l, { x: box.x + 1, y: box.y + (1 - i) * two.size * TWO_LINE_PITCH, size: two.size, font, color: rgb(0.05, 0.05, 0.15) });
    });
    return;
  }
  const display = truncateToFit(font, text, Math.max(box.width - 2, 1), size);
  const y = box.y + Math.max(0, (box.height - size) / 2) + size * 0.15;
  page.drawText(display, { x: box.x + 1, y, size, font, color: rgb(0.05, 0.05, 0.15) });
}

// How an option is marked where the agreement prints a list of them: an outline around its own
// printed word. Nothing is drawn over the word, so the agreement's wording is untouched. The
// outline clears the " / " separators either side and the row's descenders and ascenders, and the
// rows are 16pt apart so it never reaches a neighbouring row.
const CHOICE_MARK_PAD_X_PT = 1.5;
const CHOICE_MARK_BELOW_BASELINE_PT = 3;
const CHOICE_MARK_WIDTH_PT = 0.9;

// What "the same option" means. A catalogue name and the template's shorthand differ in case,
// spacing, hyphenation and the brand prefix ("INVESTMENT PORTAL MULTI-ASSET FUND" vs the printed
// "Multi-Asset Fund"), so both sides are compared with case, accents' composition, punctuation
// (hyphens, dashes, slashes, dots) and a leading product name removed. That is as far as it goes: the
// WHOLE name must then equal the option. A name that merely contains an option ("UK Gold Balanced
// Fund" contains "Gold") is a different product and must not be recorded as that one — an outline
// round the wrong word is a false statement on a signed agreement, while no outline is only silent
// (the cover's blank still names the package in full).
const BRAND_PREFIX = new RegExp(`^${BRAND.name.toLowerCase()}\\s+`);
const choiceKey = (s: string) =>
  s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\p{Pd}\p{Pc}/.,_]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(BRAND_PREFIX, "");

/** The printed option a value selects, or undefined when the list does not print it. */
export function findChoice(choices: NonNullable<EsignFieldPosition["choices"]>, value: string) {
  const key = choiceKey(value);
  return choices.find((c) => choiceKey(c.value) === key);
}

function drawChoiceMark(page: PDFPage, value: string, box: PdfBox, choices: NonNullable<EsignFieldPosition["choices"]>, pageWidth: number) {
  const choice = findChoice(choices, value);
  if (!choice) return;
  page.drawRectangle({
    x: choice.xFrac * pageWidth - CHOICE_MARK_PAD_X_PT,
    y: box.y - CHOICE_MARK_BELOW_BASELINE_PT,
    width: choice.widthFrac * pageWidth + 2 * CHOICE_MARK_PAD_X_PT,
    height: box.height + 1,
    borderColor: rgb(0.05, 0.05, 0.15),
    borderWidth: CHOICE_MARK_WIDTH_PT,
  });
}

/**
 * Stamps every render onto a fresh copy of the template PDF and returns the resulting bytes.
 * Called for BOTH the investor's live preview (auto fields only, signer-entered/signature
 * renders simply omitted from the list) and the final signed document (every field) — one
 * rendering path for both, so what the investor previews is provably the same mechanism that
 * produces what they sign, never a separate "summary" (task requirement: "the real filled
 * document, not a summary").
 */
export async function stampFields(templateBytes: Uint8Array | Buffer, renders: FieldRender[]): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(templateBytes);
  const pages = pdfDoc.getPages();
  const fonts = await PdfFonts.create(pdfDoc, ["regular", "signature"]);

  // Decide every font up front (and refuse, listing every offending field, before anything is
  // drawn). A render on a page the template doesn't have is skipped below, so it isn't checked.
  const requests: FontRequest[] = [];
  for (const render of renders) {
    if (!pages[render.page - 1]) continue;
    // A choice field prints no text (it outlines a word the template already prints), so there is
    // nothing for the fonts to encode.
    if (render.kind === "text" && !render.position.choices) requests.push({ style: "regular", text: render.text, label: render.label });
    else if (render.kind === "signature" && render.method === "typed" && render.typedText) {
      requests.push({ style: "signature", text: render.typedText, label: render.label });
    }
  }
  await fonts.prepare(requests);

  for (const render of renders) {
    const page = pages[render.page - 1];
    // A field configured for a page number beyond this template's actual page count (e.g. a
    // stale field left over after a template was replaced with a shorter document) is skipped
    // defensively rather than throwing — the rest of the document still fills correctly.
    if (!page) continue;

    const { width: pageWidth, height: pageHeight } = page.getSize();
    const box = positionToPdfBox(render.position, pageWidth, pageHeight);

    if (render.kind === "text" && render.position.choices) {
      drawChoiceMark(page, render.text, box, render.position.choices, pageWidth);
    } else if (render.kind === "text") {
      // A value starts at the agreement's own size, or smaller if the box is short; a value too
      // wide for its box is then shrunk (drawFittedText) rather than cut off — down to 6pt, or onto
      // two lines where the box is tall enough and that prints it larger, and only past that ended
      // with an ellipsis. So a longer value is never printed larger than before, and nothing that
      // used to fit is now cut short.
      const maxFontSize = render.position.fontSizePt ?? (render.position.wraps ? AGREEMENT_TEXT_SIZE_PT : Math.min(AGREEMENT_TEXT_SIZE_PT, Math.max(box.height * 0.85, 6)));
      const text = normalizeForPdf(render.text);
      drawFittedText(page, text, box, fonts.fontFor("regular", text), maxFontSize, render.position.wraps);
    } else if (render.kind === "checkbox") {
      if (render.checked) {
        const size = Math.min(box.height, box.width, 14);
        page.drawText("X", { x: box.x + 1, y: box.y + 1, size, font: fonts.fontFor("regular", "X"), color: rgb(0, 0, 0) });
      }
    } else if (render.kind === "signature") {
      if (render.method === "drawn" && render.imageBytes) {
        const png = await pdfDoc.embedPng(render.imageBytes);
        const scaled = png.scaleToFit(box.width, box.height);
        page.drawImage(png, {
          x: box.x + (box.width - scaled.width) / 2,
          y: box.y + (box.height - scaled.height) / 2,
          width: scaled.width,
          height: scaled.height,
        });
      } else if (render.method === "typed" && render.typedText) {
        const typed = normalizeForPdf(render.typedText);
        const signatureFont = fonts.fontFor("signature", typed);
        const fontSize = shrinkToFit(signatureFont, typed, box.width, Math.min(box.height * 0.75, 22));
        const y = box.y + Math.max(0, (box.height - fontSize) / 2) + fontSize * 0.15;
        page.drawText(typed, { x: box.x + 2, y, size: fontSize, font: signatureFont, color: rgb(0.1, 0.1, 0.35) });
      }
    }
  }

  return pdfDoc.save();
}

export function getPdfPageCount(bytes: Uint8Array | Buffer): Promise<number> {
  return PDFDocument.load(bytes).then((doc) => doc.getPageCount());
}

/** SHA-256 of the exact bytes given — must always be called on the FINAL stored PDF's bytes. */
export function hashPdfBytes(bytes: Uint8Array | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
