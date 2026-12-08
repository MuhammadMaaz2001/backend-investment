import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";

/** The decoded drawing operators of every page's content, as text — for asserting on how something was drawn. */
export async function pageContentText(bytes: Uint8Array | Buffer, pageIndex = 0): Promise<string> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = doc.getPages()[pageIndex];
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r as PDFRef)) : [contents];
  return streams
    .filter(Boolean)
    .map((stream) => Buffer.from(decodePDFRawStream(stream as PDFRawStream).decode()).toString("latin1"))
    .join("\n");
}

/**
 * Every text run drawn with a standard (Latin-1) font, with the size it was drawn at, in drawing
 * order. Only runs drawn by pdf-lib's standard-font path are returned — a template's own embedded-font
 * text is skipped — so on a blank page these are exactly the values stamped onto it.
 */
export async function drawnTextRuns(bytes: Uint8Array | Buffer, pageIndex = 0): Promise<{ text: string; size: number }[]> {
  const content = await pageContentText(bytes, pageIndex);
  const runs: { text: string; size: number }[] = [];
  let size = 0;
  for (const m of content.matchAll(/(?:\/[^\s/]+)\s+([\d.]+)\s+Tf|<([0-9A-Fa-f]+)>\s*Tj/g)) {
    if (m[1] !== undefined) size = Number(m[1]);
    else runs.push({ text: Buffer.from(m[2], "hex").toString("latin1"), size });
  }
  return runs;
}

/**
 * Every stroked, unfilled rectangle pdf-lib drew on a page (`page.drawRectangle` with a border and
 * no fill), as {x, y, width, height} in points — the outline the e-sign engine draws round a chosen
 * option. Only pdf-lib's own drawing is recognised, so on a template that has none of its own these
 * are exactly what was stamped.
 */
export async function drawnOutlines(bytes: Uint8Array | Buffer, pageIndex = 0): Promise<{ x: number; y: number; width: number; height: number }[]> {
  const content = await pageContentText(bytes, pageIndex);
  const num = "(-?[\\d.]+(?:e-?\\d+)?)";
  const re = new RegExp(`1 0 0 1 ${num} ${num} cm\\s+1 0 0 1 0 0 cm\\s+1 0 0 1 0 0 cm\\s+0 0 m\\s+0 ${num} l\\s+${num} ${num} l\\s+${num} 0 l\\s+h\\s+S`, "g");
  return [...content.matchAll(re)].map((m) => ({ x: Number(m[1]), y: Number(m[2]), width: Number(m[4]), height: Number(m[3]) }));
}
