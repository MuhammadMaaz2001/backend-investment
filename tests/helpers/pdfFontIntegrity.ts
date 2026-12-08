import fontkit from "@pdf-lib/fontkit";
import { PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { expect } from "vitest";

/**
 * Proves every TrueType font program embedded in a PDF is whole: it reads each one back with
 * fontkit and parses every glyph outline, failing if any glyph can't be read or if a font has no
 * drawable glyph at all. A PDF reader draws a corrupt glyph as blank, while the text layer (what
 * tests usually read back — see pdfText.ts) still looks right, so this is the only way a test
 * notices a broken embedded font. Returns how many font programs were checked.
 */
export async function assertEmbeddedFontsAreIntact(bytes: Uint8Array | Buffer): Promise<number> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const context = doc.context;
  let checked = 0;
  for (const [, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict)) continue;
    const fontFile = object.get(PDFName.of("FontFile2"));
    if (!fontFile) continue;
    const stream = context.lookup(fontFile as PDFRef, PDFRawStream);
    const font = fontkit.create(Buffer.from(decodePDFRawStream(stream).decode())) as unknown as {
      numGlyphs: number;
      getGlyph(id: number): { path: { commands: unknown[] } };
    };
    let drawable = 0;
    for (let glyph = 0; glyph < font.numGlyphs; glyph += 1) {
      const commands = font.getGlyph(glyph).path.commands; // throws on a corrupt outline
      if (commands.length > 0) drawable += 1;
    }
    expect(drawable).toBeGreaterThan(0);
    checked += 1;
  }
  return checked;
}
