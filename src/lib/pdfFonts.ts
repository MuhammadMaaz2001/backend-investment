import fs from "node:fs";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PDFFont, StandardFonts } from "pdf-lib";

// ==========================================================
// Shared font loading + text policy for every PDF this service generates (the e-sign engine's
// stampFields, the payment instructions document). One implementation so the two can never
// disagree about which text is printable.
//
// Strategy — "standard first, Noto Sans when needed":
//   - Text that the standard PDF fonts (Helvetica, Times) can encode — Latin-1/Windows-1252 — is
//     drawn with them, exactly as before. Existing plain-Latin documents are therefore unchanged
//     byte-for-byte in content, and add nothing to file size.
//   - Text with other Latin letters (Turkish ş İ, Polish ł, Vietnamese ẹ, ...) is drawn with an
//     embedded, SUBSET Noto Sans, embedded lazily only into documents that contain such text.
//   - Text in any other script (Arabic, Urdu, Devanagari, CJK, ...) is NOT printable. It is never
//     silently replaced with "?" — callers get an UnsupportedTextError and decide what to do (the
//     e-sign engine refuses; the payment instructions leave a labelled gap). See CLAUDE.md.
//   - The three "brand" styles (Inter for body text, Source Serif 4 for headings — the typefaces
//     the portals use) have no standard-font twin: they are always embedded, as subsets, and the
//     same script allowlist decides what they may print. A document that wants the company look
//     asks for them; the e-sign engine, which must stay byte-for-byte what it was, never does.
//
// Why an explicit script allowlist rather than "whatever glyphs the font has": Noto Sans has
// glyphs for scripts that need contextual shaping (Devanagari conjuncts) or right-to-left
// layout, which pdf-lib does not do. Such text would render as wrong-looking but real-looking
// output — worse than refusing. Only scripts that pdf-lib's left-to-right, one-glyph-per-
// character layout renders correctly are allowed.
// ==========================================================

export type PdfFontStyle = "regular" | "bold" | "italic" | "signature" | "brandBody" | "brandBodyBold" | "brandHeading";

type StandardStyle = "regular" | "bold" | "italic" | "signature";

const STANDARD_FONT: Record<StandardStyle, StandardFonts> = {
  regular: StandardFonts.Helvetica,
  bold: StandardFonts.HelveticaBold,
  italic: StandardFonts.HelveticaOblique,
  signature: StandardFonts.TimesRomanItalic,
};

function isStandardStyle(style: PdfFontStyle): style is StandardStyle {
  return style in STANDARD_FONT;
}

// Noto Sans (SIL OFL) from the @expo-google-fonts/noto-sans package: full-glyph static TTFs.
// A typed signature falls back to the italic face.
const UNICODE_FONT_FILE: Record<PdfFontStyle, string> = {
  regular: "@expo-google-fonts/noto-sans/400Regular/NotoSans_400Regular.ttf",
  bold: "@expo-google-fonts/noto-sans/700Bold/NotoSans_700Bold.ttf",
  italic: "@expo-google-fonts/noto-sans/400Regular_Italic/NotoSans_400Regular_Italic.ttf",
  signature: "@expo-google-fonts/noto-sans/400Regular_Italic/NotoSans_400Regular_Italic.ttf",
  // The company brand typefaces, as the portals use them (Inter for body, Source Serif 4 for
  // headings), from the same @expo-google-fonts family of packages (SIL OFL).
  brandBody: "@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf",
  brandBodyBold: "@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf",
  brandHeading: "@expo-google-fonts/source-serif-4/600SemiBold/SourceSerif4_600SemiBold.ttf",
};

// Code-point ranges the embedded font is trusted for: Latin letters (Basic, Latin-1, Extended-A,
// Extended-B, Extended Additional — precomposed under NFC), spacing modifier letters, general
// punctuation and currency symbols. No combining marks (positioning needs mark attachment).
const ALLOWED_RANGES: [number, number][] = [
  [0x0020, 0x007e],
  [0x00a0, 0x024f],
  [0x02b0, 0x02ff],
  [0x1e00, 0x1eff],
  [0x2010, 0x2027],
  [0x2030, 0x205e],
  [0x20a0, 0x20bf],
];

function inAllowedRange(cp: number): boolean {
  return ALLOWED_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

/** Canonical form for drawing: NFC (so é/ş are single characters), and line breaks/tabs/other
 * control characters — which no PDF text operator can draw — become spaces. */
export function normalizeForPdf(text: string): string {
  return text.normalize("NFC").replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
}

export interface UnsupportedTextItem {
  /** Human name of where the text came from (a field label), for the caller's message. */
  label?: string;
  /** The distinct characters that can't be printed. */
  characters: string[];
}

export class UnsupportedTextError extends Error {
  constructor(public items: UnsupportedTextItem[]) {
    super("Some text contains characters that cannot be printed in a PDF");
    this.name = "UnsupportedTextError";
  }
}

// ---------- A workaround for a bug in the font subsetter ----------
//
// @pdf-lib/fontkit's TrueType subsetter copies each glyph's bytes out of the source font
// unchanged, then writes the subset's glyph index in the compact "short" format whenever the
// subset is small — a format that can only address even offsets. Fonts whose own glyph index is
// the long format (Noto Sans, Inter) have glyphs of odd length, so the subset's index points into
// the middle of glyphs: the embedded font is corrupt, and most letters come out blank in a PDF
// reader (the text is still there to copy or search, which is why a text-only check never noticed).
// Padding every glyph to a multiple of four bytes keeps every offset even; the padding is ignored
// by readers. Fonts with a short-format index (Source Serif 4) were never affected.
// pdf-lib creates its own fontkit fonts, so the fix is applied through the fontkit object handed
// to registerFontkit.

type SubsetLike = { glyf: Uint8Array[]; offset: number; _addGlyph(gid: number): number };
type FontkitFontLike = { createSubset(): SubsetLike };

function withPaddedGlyphs<T extends FontkitFontLike>(font: T): T {
  const createSubset = font.createSubset.bind(font);
  font.createSubset = () => {
    const subset = createSubset();
    const addGlyph = subset._addGlyph.bind(subset);
    subset._addGlyph = (gid: number) => {
      const index = addGlyph(gid);
      const bytes = subset.glyf[index];
      const padding = (4 - (bytes.length % 4)) % 4;
      if (padding > 0) {
        // The subsetter's own Buffer type (not Node's), so build the padded copy with its constructor.
        const Bytes = bytes.constructor as new (length: number) => Uint8Array;
        const padded = new Bytes(bytes.length + padding);
        padded.fill(0);
        padded.set(bytes, 0);
        subset.glyf[index] = padded;
        subset.offset += padding;
      }
      return index;
    };
    return subset;
  };
  return font;
}

const subsettingFontkit = {
  ...fontkit,
  create: (...args: Parameters<typeof fontkit.create>) => withPaddedGlyphs(fontkit.create(...args) as unknown as FontkitFontLike),
} as unknown as typeof fontkit;

// ---------- Lazy, process-wide caches ----------

const fontBytesCache = new Map<string, Buffer>();
function unicodeFontBytes(style: PdfFontStyle): Buffer {
  const spec = UNICODE_FONT_FILE[style];
  let bytes = fontBytesCache.get(spec);
  if (!bytes) {
    bytes = fs.readFileSync(require.resolve(spec));
    fontBytesCache.set(spec, bytes);
  }
  return bytes;
}

type FontkitFont = ReturnType<typeof fontkit.create>;
const coverageCache = new Map<string, FontkitFont>();
function unicodeCoverage(style: PdfFontStyle): FontkitFont {
  const spec = UNICODE_FONT_FILE[style];
  let font = coverageCache.get(spec);
  if (!font) {
    font = fontkit.create(unicodeFontBytes(style));
    coverageCache.set(spec, font);
  }
  return font;
}

const winAnsiCache = new Map<PdfFontStyle, Set<number>>();
function winAnsiSet(style: StandardStyle, standard: PDFFont): Set<number> {
  let set = winAnsiCache.get(style);
  if (!set) {
    set = new Set(standard.getCharacterSet());
    winAnsiCache.set(style, set);
  }
  return set;
}

// ---------- Planning: which font draws this text? ----------

export type FontPlan = { kind: "standard" } | { kind: "unicode" } | { kind: "unsupported"; characters: string[] };

let scratchStandard: Promise<Map<PdfFontStyle, PDFFont>> | undefined;
async function standardForCharset(): Promise<Map<PdfFontStyle, PDFFont>> {
  scratchStandard ??= (async () => {
    const doc = await PDFDocument.create();
    const map = new Map<PdfFontStyle, PDFFont>();
    for (const style of Object.keys(STANDARD_FONT) as StandardStyle[]) map.set(style, await doc.embedFont(STANDARD_FONT[style]));
    return map;
  })();
  return scratchStandard;
}

/** Which font would draw `text` in `style`, or which characters make it undrawable. Independent
 * of any document — usable to check text before deciding what to do with it. */
export async function planText(style: PdfFontStyle, text: string): Promise<FontPlan> {
  const normalized = normalizeForPdf(text);
  const chars = Array.from(normalized);
  if (isStandardStyle(style)) {
    const winAnsi = winAnsiSet(style, (await standardForCharset()).get(style)!);
    if (chars.every((ch) => winAnsi.has(ch.codePointAt(0)!))) return { kind: "standard" };
  }

  const coverage = unicodeCoverage(style);
  const bad = chars.filter((ch) => {
    const cp = ch.codePointAt(0)!;
    return !(inAllowedRange(cp) && coverage.hasGlyphForCodePoint(cp));
  });
  if (bad.length > 0) return { kind: "unsupported", characters: [...new Set(bad)] };
  return { kind: "unicode" };
}

/**
 * A person's or company's name in Latin script (accented Latin allowed), as every name is entered (lib/latinName.ts): at least one letter, every
 * letter a Latin one, and every character one the agreement's embedded font draws (the same ranges and glyph check as planText, synchronously).
 * So a name that passes here never fails to print at signing, and compliance screens the name exactly as entered.
 */
export function isLatinNameText(text: string): boolean {
  const chars = Array.from(normalizeForPdf(text));
  if (!chars.some((ch) => /\p{L}/u.test(ch))) return false;
  const coverage = unicodeCoverage("regular");
  return chars.every((ch) => {
    const cp = ch.codePointAt(0)!;
    // A letter must be Latin, or a script-neutral modifier letter used in transliteration (ʿ, ʾ) — which the ranges below confine to Latin use.
    if (/\p{L}/u.test(ch) && !/[\p{Script=Latin}\p{Script=Common}]/u.test(ch)) return false;
    return inAllowedRange(cp) && coverage.hasGlyphForCodePoint(cp);
  });
}

export async function isPrintable(text: string, style: PdfFontStyle = "regular"): Promise<boolean> {
  return (await planText(style, text)).kind !== "unsupported";
}

export interface FontRequest {
  style: PdfFontStyle;
  text: string;
  label?: string;
}

/** Fonts for one PDFDocument. `create` embeds the standard faces up front, in the given order
 * (so a document that needs no Noto is laid out exactly as before); `prepare` looks at all the
 * text the document will draw, embeds the Noto faces only if some text needs them, and refuses
 * (UnsupportedTextError, listing every offender) if any text is undrawable — before anything is
 * drawn. After `prepare`, `fontFor` is synchronous. */
export class PdfFonts {
  private standard = new Map<PdfFontStyle, PDFFont>();
  private unicode = new Map<PdfFontStyle, PDFFont>();
  private requestedBrandStyles = new Set<PdfFontStyle>();
  private constructor(private doc: PDFDocument) {}

  static async create(doc: PDFDocument, styles: PdfFontStyle[]): Promise<PdfFonts> {
    const fonts = new PdfFonts(doc);
    for (const style of styles) if (!isStandardStyle(style)) fonts.requestedBrandStyles.add(style);
    for (const style of styles) if (isStandardStyle(style)) fonts.standard.set(style, await doc.embedFont(STANDARD_FONT[style]));
    return fonts;
  }

  async prepare(requests: FontRequest[]): Promise<void> {
    const problems: UnsupportedTextItem[] = [];
    const needUnicode = new Set<PdfFontStyle>();
    for (const req of requests) {
      const plan = await planText(req.style, req.text);
      if (plan.kind === "unsupported") problems.push({ label: req.label, characters: plan.characters });
      else if (plan.kind === "unicode") needUnicode.add(req.style);
    }
    // A brand style is always embedded, even for text plain Latin-1 could have drawn.
    for (const style of this.requestedBrandStyles) needUnicode.add(style);
    if (problems.length > 0) throw new UnsupportedTextError(problems);

    if (needUnicode.size > 0) this.doc.registerFontkit(subsettingFontkit);
    for (const style of needUnicode) {
      if (this.unicode.has(style)) continue;
      // subset: only the glyphs actually used are written into the PDF, not the whole ~600 KB font.
      this.unicode.set(style, await this.doc.embedFont(unicodeFontBytes(style), { subset: true }));
    }
  }

  /** The font to draw `text` with. Text must have been passed to `prepare` (or be plain Latin-1). */
  fontFor(style: PdfFontStyle, text: string): PDFFont {
    if (!isStandardStyle(style)) {
      const brand = this.unicode.get(style);
      if (!brand) throw new Error(`Font style "${style}" was not registered and prepared for this document`);
      return brand;
    }
    const standard = this.standard.get(style);
    if (!standard) throw new Error(`Font style "${style}" was not registered for this document`);
    const winAnsi = winAnsiSet(style, standard);
    if (Array.from(normalizeForPdf(text)).every((ch) => winAnsi.has(ch.codePointAt(0)!))) return standard;
    const unicode = this.unicode.get(style);
    if (!unicode) throw new Error("Text needing an embedded font was not passed to prepare()");
    return unicode;
  }
}
