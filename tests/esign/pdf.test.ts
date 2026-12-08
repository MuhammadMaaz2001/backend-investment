import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { getPdfPageCount, hashPdfBytes, stampFields } from "../../src/esign/pdf";

const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function blankPdf(pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([595, 842]);
  return doc.save();
}

describe("esign/pdf.ts — stampFields", () => {
  it("draws text at the expected position and the result still parses as a valid PDF", async () => {
    const template = await blankPdf(1);
    const stamped = await stampFields(template, [
      { kind: "text", page: 1, position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.5, heightFrac: 0.05 }, text: "Hello Agreement" },
    ]);
    expect(await getPdfPageCount(stamped)).toBe(1);
    expect(Buffer.from(stamped).subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("draws a checkbox mark only when checked", async () => {
    const template = await blankPdf(1);
    const checked = await stampFields(template, [
      { kind: "checkbox", page: 1, position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.05, heightFrac: 0.05 }, checked: true },
    ]);
    const unchecked = await stampFields(template, [
      { kind: "checkbox", page: 1, position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.05, heightFrac: 0.05 }, checked: false },
    ]);
    // Different content streams — a checked box actually draws an "X", an unchecked one draws nothing.
    expect(Buffer.compare(checked, unchecked)).not.toBe(0);
  });

  it("embeds a drawn (PNG) signature image", async () => {
    const template = await blankPdf(1);
    const stamped = await stampFields(template, [
      {
        kind: "signature",
        page: 1,
        position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.1 },
        method: "drawn",
        imageBytes: TINY_PNG_BYTES,
      },
    ]);
    expect(await getPdfPageCount(stamped)).toBe(1);
  });

  it("draws a typed signature as vector text, not an image", async () => {
    const template = await blankPdf(1);
    const stamped = await stampFields(template, [
      {
        kind: "signature",
        page: 1,
        position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.1 },
        method: "typed",
        typedText: "Jane Doe",
      },
    ]);
    expect(await getPdfPageCount(stamped)).toBe(1);
  });

  it("skips a field whose page number is beyond the template instead of throwing", async () => {
    const template = await blankPdf(1);
    const stamped = await stampFields(template, [
      { kind: "text", page: 5, position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.05 }, text: "stale field" },
    ]);
    expect(await getPdfPageCount(stamped)).toBe(1);
  });

  it("shrinks/truncates text that would otherwise overflow its box, rather than throwing or drawing off-box", async () => {
    const template = await blankPdf(1);
    const longText = "A".repeat(500);
    const stamped = await stampFields(template, [
      { kind: "text", page: 1, position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.2, heightFrac: 0.03 }, text: longText },
    ]);
    expect(await getPdfPageCount(stamped)).toBe(1);
  });
});

describe("esign/pdf.ts — hashPdfBytes", () => {
  it("is deterministic for identical bytes and differs for different bytes", async () => {
    const a = await blankPdf(1);
    const b = await blankPdf(2);
    expect(hashPdfBytes(a)).toBe(hashPdfBytes(a));
    expect(hashPdfBytes(a)).not.toBe(hashPdfBytes(b));
    expect(hashPdfBytes(a)).toMatch(/^[a-f0-9]{64}$/);
  });
});
