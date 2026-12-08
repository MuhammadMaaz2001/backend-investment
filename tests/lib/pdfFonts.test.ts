import { describe, expect, it } from "vitest";
import { PDFDocument, PDFName, PDFDict } from "pdf-lib";
import { UnsupportedTextError, isPrintable, normalizeForPdf, planText } from "../../src/lib/pdfFonts";
import { stampFields } from "../../src/esign/pdf";
import { renderPaymentInstructionsPdf } from "../../src/investments/paymentInstructionsPdf";
import { extractPdfText } from "../helpers/pdfText";
import { assertEmbeddedFontsAreIntact } from "../helpers/pdfFontIntegrity";

async function blankPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  return doc.save();
}

const POSITION = { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.6, heightFrac: 0.05 };

async function fontNames(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const fonts = doc.getPages()[0].node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
  const names = (fonts?.entries() ?? []).map(([, ref]) => String((doc.context.lookup(ref as never, PDFDict).get(PDFName.of("BaseFont")) as PDFName).asString()).replace(/^\//, ""));
  return [...new Set(names)].sort();
}

describe("pdfFonts — which text is printable", () => {
  it("plain Latin-1 (including accents and Windows-1252 punctuation) uses the standard fonts", async () => {
    for (const text of ["John Smith", "José Ñuñez", "Zoë Müller — “quoted” €5", "O'Brien"]) {
      expect((await planText("regular", text)).kind).toBe("standard");
    }
  });

  it("other Latin letters (Turkish, Polish, Vietnamese, Romanian) use the embedded font", async () => {
    for (const text of ["İbrahim Şahin", "Łukasz Wójcik", "Nguyễn Thị Hà", "Ștefan Țepeș", "Ayşe Ğ"]) {
      expect((await planText("regular", text)).kind).toBe("unicode");
    }
  });

  it("text that needs no shaping fixes itself: a decomposed ş is composed before drawing", async () => {
    const decomposed = "ş"; // s + combining cedilla
    expect(normalizeForPdf(decomposed)).toBe("ş");
    expect((await planText("regular", decomposed)).kind).toBe("unicode");
  });

  it("Arabic, Urdu, Devanagari, CJK and emoji are NOT printable — Devanagari despite the font having glyphs for it", async () => {
    for (const text of ["محمد علي", "احمد خان", "अमित", "张伟", "Name 😀"]) {
      const plan = await planText("regular", text);
      expect(plan.kind).toBe("unsupported");
      expect(await isPrintable(text)).toBe(false);
    }
    const plan = await planText("regular", "Ali محمد");
    expect(plan).toEqual({ kind: "unsupported", characters: ["م", "ح", "م", "د"].filter((c, i, a) => a.indexOf(c) === i) });
  });

  it("line breaks and tabs are turned into spaces rather than crashing the PDF library", () => {
    expect(normalizeForPdf("a\r\nb\tc\n\nd")).toBe("a b c d");
  });
});

describe("pdfFonts — in the e-sign stamping", () => {
  it("plain-Latin agreements embed only the standard fonts — no font programs at all", async () => {
    const out = await stampFields(await blankPdf(), [
      { kind: "text", page: 1, position: POSITION, text: "José Ñuñez de la Peña" },
      { kind: "signature", page: 1, position: POSITION, method: "typed", typedText: "José Ñuñez" },
    ]);
    expect(await fontNames(out)).toEqual(["Helvetica", "Times-Italic"].sort());
    expect(Buffer.from(out).toString("latin1")).not.toContain("FontFile2");
  });

  it("Latin Extended text is embedded as a SUBSET — a few KB, not the ~600 KB font — and reads back correctly", async () => {
    const template = await blankPdf();
    const plain = await stampFields(template, [{ kind: "text", page: 1, position: POSITION, text: "Jose Nunez" }]);
    const ext = await stampFields(template, [
      { kind: "text", page: 1, position: POSITION, text: "İbrahim Şahin Łukasz Nguyễn" },
      { kind: "signature", page: 1, position: POSITION, method: "typed", typedText: "İbrahim Şahin" },
    ]);
    expect(await extractPdfText(ext)).toEqual(expect.arrayContaining(["İbrahim Şahin Łukasz Nguyễn", "İbrahim Şahin"]));
    expect(ext.length - plain.length).toBeLessThan(60_000);
    expect(ext.length).toBeLessThan(150_000);
  });

  it("the embedded subset font is intact — every glyph outline can be read back, so no letter prints blank", async () => {
    // A regression test for a bug in the subsetter (see lib/pdfFonts.ts): fonts with a long-format
    // glyph index (Noto Sans) came out with corrupt outlines, so a PDF reader drew most letters
    // blank while the text layer still read correctly. Reading the text back can't catch that.
    const ext = await stampFields(await blankPdf(), [{ kind: "text", page: 1, position: POSITION, text: "İbrahim Şahin Łukasz Nguyễn" }]);
    expect(await assertEmbeddedFontsAreIntact(ext)).toBeGreaterThanOrEqual(1);
  });

  it("refuses unprintable text before drawing anything, naming every offending field", async () => {
    const attempt = stampFields(await blankPdf(), [
      { kind: "text", page: 1, position: POSITION, text: "Fine Name", label: "Investor Name" },
      { kind: "text", page: 1, position: POSITION, text: "محمد", label: "Bank Account" },
      { kind: "text", page: 1, position: POSITION, text: "张伟", label: "Company Name" },
    ]);
    await expect(attempt).rejects.toBeInstanceOf(UnsupportedTextError);
    await attempt.catch((err: UnsupportedTextError) => {
      expect(err.items.map((i) => i.label)).toEqual(["Bank Account", "Company Name"]);
    });
  });

  it("a render on a page the template doesn't have is skipped, as before, even if its text is unprintable", async () => {
    const out = await stampFields(await blankPdf(), [{ kind: "text", page: 9, position: POSITION, text: "محمد" }]);
    expect(out.length).toBeGreaterThan(0);
  });
});

describe("pdfFonts — in the payment instructions document", () => {
  const bank = {
    bankName: "Harbour Test Bank",
    accountName: "Alpha Receiving Ltd",
    accountNumber: "ACC-1122334455",
    iban: null,
    swiftBic: null,
    achRoutingNumber: null,
    fedwireRoutingNumber: null,
    bankAddress: "1 Harbour Road",
    currency: "USD",
  };
  const base = { contactName: null, packageName: "Gold", amount: "USD 1.00", reference: "BX-1", bank, notes: ["Note."], issuedOn: "1 January 2026", supportEmail: "a@b.co" };

  it("embeds the brand typefaces (Inter for text, Source Serif 4 for headings) — not the standard fonts", async () => {
    const out = await renderPaymentInstructionsPdf({ ...base, investorName: "Jane Example" });
    // Subset names carry a random tag suffix; compare the family.
    const families = (await fontNames(out)).map((n) => n.replace(/-\d+$/, ""));
    expect(families).toEqual(["Inter-Regular", "Inter-SemiBold", "SourceSerif4-SemiBold"]);
  });

  it("the brand fonts are subset (a few KB each, not the ~340 KB fonts) and intact — every glyph outline reads back", async () => {
    const out = await renderPaymentInstructionsPdf({ ...base, investorName: "Jane Example" });
    expect(await assertEmbeddedFontsAreIntact(out)).toBe(3);
    // Three font subsets plus the ~35 KB logo.
    expect(out.length).toBeLessThan(120_000);
  });

  it("Latin Extended names and addresses render correctly, subset-embedded", async () => {
    const out = await renderPaymentInstructionsPdf({ ...base, investorName: "İbrahim Şahin", bank: { ...bank, bankAddress: "Ştefan cel Mare 1\nBucureşti" } });
    const text = await extractPdfText(out);
    expect(text).toContain("İbrahim Şahin");
    expect(text.join(" ")).toContain("Ştefan cel Mare 1, Bucureşti");
    expect(await assertEmbeddedFontsAreIntact(out)).toBe(3);
  });

  it("refuses a payment detail it can't print, naming it", async () => {
    await expect(renderPaymentInstructionsPdf({ ...base, investorName: "Jane", bank: { ...bank, accountName: "بنك" } })).rejects.toMatchObject({
      items: [{ label: "Account name" }],
    });
  });
});
