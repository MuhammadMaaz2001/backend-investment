import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
} from "pdf-lib";

/**
 * Pulls every string a pdf-lib document draws out of the raw PDF bytes, so a test can assert on
 * what a reader would actually see rather than on internal structure. Returns one string per
 * drawn run, in drawing order, across all pages.
 *
 * Standard fonts (Helvetica/Times) write WinAnsi bytes as `<hex> Tj`; an embedded font (Noto Sans)
 * writes 2-byte glyph ids, which are turned back into characters through the font's own
 * ToUnicode table — the same table a PDF reader uses for copy/paste and search, so a name that
 * decodes here is a name a person can search for in the document.
 */
export async function extractPdfText(bytes: Uint8Array | Buffer): Promise<string[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const runs: string[] = [];

  const streamText = (stream: unknown): string =>
    Buffer.from(decodePDFRawStream(stream as PDFRawStream).decode()).toString("latin1");

  for (const page of doc.getPages()) {
    const resources = page.node.Resources();
    const fontDict = resources?.lookupMaybe(PDFName.of("Font"), PDFDict);
    // font resource name -> ToUnicode map (only for embedded Unicode fonts)
    const toUnicode = new Map<string, Map<number, string>>();
    if (fontDict) {
      for (const [name, ref] of fontDict.entries()) {
        const font = ctx.lookup(ref as PDFRef, PDFDict);
        const tu = font.lookupMaybe(PDFName.of("ToUnicode"), PDFRawStream);
        if (tu) toUnicode.set(name.asString(), parseToUnicode(streamText(tu)));
      }
    }

    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map((r) => ctx.lookup(r as PDFRef)) : [contents];
    let currentFont = "";
    for (const stream of streams) {
      if (!stream) continue;
      const content = streamText(stream);
      // Walk operators in order so each Tj is decoded with the font selected by the last Tf.
      for (const m of content.matchAll(/(\/[^\s/]+)\s+[\d.]+\s+Tf|<([0-9A-Fa-f]+)>\s*Tj/g)) {
        if (m[1]) {
          currentFont = m[1];
        } else {
          const hex = m[2];
          const map = toUnicode.get(currentFont);
          if (map) {
            let out = "";
            for (let i = 0; i + 4 <= hex.length; i += 4) out += map.get(parseInt(hex.slice(i, i + 4), 16)) ?? "�";
            runs.push(out);
          } else {
            runs.push(Buffer.from(hex, "hex").toString("latin1"));
          }
        }
      }
    }
  }
  return runs;
}

function parseToUnicode(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  const decode = (hex: string) => {
    let out = "";
    for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return out;
  };
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(parseInt(m[1], 16), decode(m[2]));
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g)) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      if (m[3]) {
        const base = m[3];
        const first = parseInt(base, 16);
        for (let c = lo; c <= hi; c += 1) map.set(c, decode((first + (c - lo)).toString(16).padStart(base.length, "0")));
      } else {
        const items = [...m[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1]);
        items.forEach((h, i) => map.set(lo + i, decode(h)));
      }
    }
  }
  return map;
}
