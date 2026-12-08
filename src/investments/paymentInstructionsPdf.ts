import { PDFDocument, PDFFont, PDFPage, rgb } from "pdf-lib";
import { FontRequest, PdfFontStyle, PdfFonts, normalizeForPdf } from "../lib/pdfFonts";
import { BRAND } from "../config/brand";

// Renders the "Payment Instructions" document. Same PDF library as the e-sign engine
// (esign/pdf.ts — pdf-lib, pure JS, fully in-process) and the same shared font handling
// (lib/pdfFonts.ts); no second of either. Pure function of its input: no database, no clock, no
// environment reads — the caller passes everything in, which is what makes "the document shows
// exactly the bank details it was given" easy to prove.
//
// Look: the identity the portals use — the product's name as a text letterhead (config/brand.ts),
// Source Serif 4 for the title and section headings, Inter for everything else, and the portal
// palette (gold accent, near-black text, cream panel, warm hairlines). Presentation only: the
// wording and the data it prints are unchanged.
//
// Text policy (see lib/pdfFonts.ts): every string is drawn in an embedded subset of Inter or
// Source Serif 4, which cover the same Latin letters the old Noto fallback did; any other script
// (Arabic, Urdu, ...) can't be printed. Never "?" — instead the caller (paymentInstructions.ts)
// leaves who-it's-for (name, company, contact, package name) as a plainly-worded gap, since the
// document is still fully usable at the bank without it, while anything the transfer depends on
// (amount, reference, bank details, notes) is never approximated or left out: this render throws
// UnsupportedTextError and the caller refuses.

export const PAYMENT_INSTRUCTIONS_TITLE = "Payment Instructions";

// Printed where a name/package can't be drawn. Plain Latin-1 by design.
export const UNPRINTABLE_PLACEHOLDER = `Shown in your ${BRAND.name} account`;

export interface PaymentInstructionsBank {
  bankName: string;
  accountName: string;
  accountNumber: string | null;
  iban: string | null;
  swiftBic: string | null;
  achRoutingNumber: string | null;
  fedwireRoutingNumber: string | null;
  bankAddress: string;
  city?: string | null;
  stateProvince?: string | null;
  postalCode?: string | null;
  /** The readable country name (not the ISO code), printed as the last line of the address. */
  countryName?: string | null;
  currency: string;
}

export interface PaymentInstructionsData {
  investorName: string;
  /** A business investor's own contact person — printed under the company name. Null for an individual. */
  contactName: string | null;
  packageName: string;
  /** What the investor still has to send, already formatted for display, e.g. "USD 50,000.00". */
  amount: string;
  /**
   * Set only when some of the money has already arrived (a shortfall): the agreement's full
   * amount and what was received, so the document shows how the amount to send was reached
   * rather than presenting the difference as if it were the whole investment.
   */
  alreadyReceived?: { agreementAmount: string; received: string } | null;
  reference: string;
  bank: PaymentInstructionsBank;
  notes: string[];
  issuedOn: string;
  supportEmail: string;
}

const PAGE_WIDTH = 595.28; // A4
const PAGE_HEIGHT = 841.89;
const MARGIN = 48;
const TOP_MARGIN = 34;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

// The portals' palette (investor-web's globals.css): gold accent #c39967, brand
// grey #a5adb6, near-black text #212121, cream #faf8f5, hairline border #e5e1da. MUTED is a
// darker neutral for small secondary text: the brand grey itself is too pale to read comfortably
// on paper at 9pt, so it is kept for rules and decoration.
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

export function wrap(font: PDFFont, text: string, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    // A single unbroken token wider than the line (a long IBAN with no spaces, say) is split by
    // character rather than allowed to run off the page.
    let rest = word;
    while (font.widthOfTextAtSize(rest, size) > maxWidth && rest.length > 1) {
      let cut = rest.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut -= 1;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    current = rest;
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

/** The size, at most `size` and not below 6, at which `text` fits on one line of `maxWidth`. */
export function sizeToFit(font: PDFFont, text: string, size: number, maxWidth: number): number {
  let fitted = size;
  while (fitted > 6 && font.widthOfTextAtSize(text, fitted) > maxWidth) fitted -= 0.5;
  return fitted;
}

interface DetailRow {
  label: string;
  value: string;
  bold?: boolean;
}

export async function renderPaymentInstructionsPdf(data: PaymentInstructionsData): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(PAYMENT_INSTRUCTIONS_TITLE);
  doc.setAuthor(BRAND.name);
  doc.setSubject(`Payment instructions for reference ${data.reference}`);

  const fonts = await PdfFonts.create(doc, [BODY, BODY_BOLD, HEADING]);

  // Everything the layout will print that comes from data, gathered first so fonts are decided
  // (and undrawable text refused) before anything is drawn.
  const bank = data.bank;
  // Street address, then city, "state postal code", and the country's name — each only when the
  // account has it. The country is printed as a name, not its ISO code, so it reads plainly.
  const addressLines = [
    ...bank.bankAddress.split(/\r?\n/).map((l) => l.trim()),
    bank.city,
    [bank.stateProvince, bank.postalCode].filter(Boolean).join(" "),
    bank.countryName,
  ].filter((l): l is string => Boolean(l && l.trim()));

  const preparedForRows: DetailRow[] = [
    { label: data.contactName ? "Company" : "Investor", value: data.investorName },
    ...(data.contactName ? [{ label: "Contact", value: data.contactName }] : []),
    { label: "Package", value: data.packageName },
    ...(data.alreadyReceived
      ? [
          { label: "Agreement amount", value: data.alreadyReceived.agreementAmount },
          { label: "Already received", value: data.alreadyReceived.received },
        ]
      : []),
    { label: data.alreadyReceived ? "Amount still to send" : "Amount to transfer", value: data.amount, bold: true },
  ];
  const bankRows: DetailRow[] = [
    { label: "Bank name", value: bank.bankName },
    { label: "Account name", value: bank.accountName },
    ...(bank.accountNumber ? [{ label: "Account number", value: bank.accountNumber, bold: true }] : []),
    ...(bank.iban ? [{ label: "IBAN", value: bank.iban, bold: true }] : []),
    ...(bank.swiftBic ? [{ label: "SWIFT / BIC", value: bank.swiftBic }] : []),
    ...(bank.achRoutingNumber ? [{ label: "ACH routing number", value: bank.achRoutingNumber }] : []),
    ...(bank.fedwireRoutingNumber ? [{ label: "Fedwire routing number", value: bank.fedwireRoutingNumber }] : []),
    // Free text with real line breaks — printed as one comma-separated line.
    { label: "Bank address", value: addressLines.join(", ") },
    { label: "Currency", value: bank.currency },
  ];

  const requests: FontRequest[] = [
    ...[...preparedForRows, ...bankRows].flatMap((r) => [{ style: BODY as PdfFontStyle, text: r.label }, { style: (r.bold ? BODY_BOLD : BODY) as PdfFontStyle, text: r.value, label: r.label }]),
    { style: HEADING, text: data.reference, label: "Payment reference" },
    { style: BODY, text: data.issuedOn, label: "Issue date" },
    { style: BODY, text: data.supportEmail, label: "Contact email" },
    ...data.notes.map((text) => ({ style: BODY as PdfFontStyle, text, label: "Notes" })),
  ];
  await fonts.prepare(requests);

  // Drawing helpers — every string is normalized and drawn with the font chosen for it.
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
    // Letterhead: the product's name on the left, the document's name and issue date on the right, and a
    // gold rule beneath.
    const name = fit(HEADING, BRAND.name);
    page.drawText(name.text, { x: MARGIN, y: PAGE_HEIGHT - TOP_MARGIN - 34, size: 18, font: name.font, color: DARK });
    const title = fit(HEADING, PAYMENT_INSTRUCTIONS_TITLE);
    page.drawText(title.text, {
      x: PAGE_WIDTH - MARGIN - title.font.widthOfTextAtSize(title.text, 24),
      y: PAGE_HEIGHT - TOP_MARGIN - 30,
      size: 24,
      font: title.font,
      color: DARK,
    });
    const issued = fit(BODY, `Issued ${data.issuedOn}`);
    page.drawText(issued.text, {
      x: PAGE_WIDTH - MARGIN - issued.font.widthOfTextAtSize(issued.text, 9.5),
      y: PAGE_HEIGHT - TOP_MARGIN - 48,
      size: 9.5,
      font: issued.font,
      color: MUTED,
    });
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

  // A hairline above a serif heading — the portals' own section treatment.
  const sectionHeading = (text: string) => {
    ensureSpace(44);
    y -= 8;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_WIDTH - MARGIN, y }, thickness: 0.75, color: BORDER });
    const h = fit(HEADING, text);
    page.drawText(h.text, { x: MARGIN, y: y - 17, size: 13, font: h.font, color: DARK });
    y -= 26;
  };

  // The label wraps inside its own column and the value inside its own, so neither ever runs into the other.
  const LABEL_WIDTH = 130;
  const COLUMN_GAP = 12;
  const row = ({ label, value, bold }: DetailRow) => {
    const l = fit(BODY, label);
    const v = fit(bold ? BODY_BOLD : BODY, value);
    const labelLines = wrap(l.font, l.text, 9, LABEL_WIDTH - COLUMN_GAP);
    const lines = wrap(v.font, v.text, 10.5, CONTENT_WIDTH - LABEL_WIDTH);
    const height = Math.max(labelLines.length * 12, lines.length * 14.5);
    ensureSpace(height + 4);
    labelLines.forEach((line, n) => page.drawText(line, { x: MARGIN, y: y - 11 - n * 12, size: 9, font: l.font, color: MUTED }));
    lines.forEach((line, n) => page.drawText(line, { x: MARGIN + LABEL_WIDTH, y: y - 11 - n * 14.5, size: 10.5, font: v.font, color: DARK }));
    y -= height + 2.5;
  };

  startPage();

  paragraph(
    `These are the details for sending your investment payment to ${BRAND.company}. This document is not an invoice or a receipt.`,
    BODY,
    9.5,
    MUTED,
  );

  // Who and what it's for.
  sectionHeading("Prepared for");
  preparedForRows.forEach(row);

  // The reference — a cream panel with a gold edge and large type, because a transfer that
  // arrives without it can't be matched.
  y -= 8;
  const boxHeight = 74;
  ensureSpace(boxHeight + 12);
  page.drawRectangle({
    x: MARGIN,
    y: y - boxHeight,
    width: CONTENT_WIDTH,
    height: boxHeight,
    color: CREAM,
    borderColor: GOLD,
    borderWidth: 1,
  });
  page.drawRectangle({ x: MARGIN, y: y - boxHeight, width: 5, height: boxHeight, color: GOLD });
  const refLabel = fit(BODY_BOLD, "PAYMENT REFERENCE");
  page.drawText(refLabel.text, { x: MARGIN + 20, y: y - 22, size: 8.5, font: refLabel.font, color: MUTED });
  const ref = fit(HEADING, data.reference);
  page.drawText(ref.text, { x: MARGIN + 20, y: y - 50, size: sizeToFit(ref.font, ref.text, 30, CONTENT_WIDTH - 40), font: ref.font, color: DARK });
  const refHint = fit(BODY, "Put this reference on your transfer so we can match it to your investment.");
  page.drawText(refHint.text, { x: MARGIN + 20, y: y - 65, size: 9, font: refHint.font, color: MUTED });
  y -= boxHeight + 6;

  // Bank details — only the lines this account actually has.
  sectionHeading("Send your payment to");
  bankRows.forEach(row);

  // Notes.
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

  // Footer on every page.
  const total = pages.length;
  const contact = fit(BODY, `Questions? Contact us at ${data.supportEmail}`);
  const brand = fit(BODY_BOLD, BRAND.name);
  pages.forEach((p, i) => {
    p.drawLine({
      start: { x: MARGIN, y: MARGIN },
      end: { x: PAGE_WIDTH - MARGIN, y: MARGIN },
      thickness: 0.75,
      color: BRAND_GREY,
    });
    p.drawText(contact.text, { x: MARGIN, y: MARGIN - 14, size: 8.5, font: contact.font, color: MUTED });
    const brandWidth = brand.font.widthOfTextAtSize(brand.text, 9);
    p.drawText(brand.text, { x: PAGE_WIDTH - MARGIN - brandWidth, y: MARGIN - 14, size: 9, font: brand.font, color: DARK });
    if (total > 1) {
      const pageLabel = fit(BODY, `Page ${i + 1} of ${total}`);
      p.drawText(pageLabel.text, {
        x: PAGE_WIDTH - MARGIN - brandWidth - 16 - pageLabel.font.widthOfTextAtSize(pageLabel.text, 8.5),
        y: MARGIN - 14,
        size: 8.5,
        font: pageLabel.font,
        color: MUTED,
      });
    }
  });

  return doc.save();
}
