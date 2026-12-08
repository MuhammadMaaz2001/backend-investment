import { readFileSync } from "fs";
import { join } from "path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { Prisma } from "../../src/generated/prisma/client";
import { renderStatementPdf, type StatementDocument } from "../../src/statements/pdf";
import { LEGS, type CashEntry, type EntryKind, type StatementTotals } from "../../src/statements/entries";
import { accountStatementDocument, payoutAdviceDocument, usd, type Who } from "../../src/statements/service";
import { monthlyStatementDocument } from "../../src/statements/monthly";
import { periodicStatementDocument } from "../../src/statements/periodic";
import { maturityStatementDocument } from "../../src/statements/maturity";
import { investmentConfirmationDocument, signingCertificateDocument, withdrawalConfirmationDocument } from "../../src/statements/investorDocuments";
import { renderPaymentInstructionsPdf, type PaymentInstructionsData } from "../../src/investments/paymentInstructionsPdf";
import { stampFields, type FieldRender } from "../../src/esign/pdf";
import { positionToPdfBox } from "../../src/esign/fieldPosition";
import { PREVIEW_SAMPLES } from "../../src/esign/templatePreview";
import { AGREEMENT_FIELDS, positionFor } from "../../scripts/lib/agreementTemplateFields";
import { LONG, bottom, layoutProblems, recordDrawnText, right, squash, top, type DrawnText } from "../helpers/pdfLayout";

// Every PDF the system generates, laid out with the longest realistic values (a company name and a person's full name with a middle
// name, the longest package name, twelve-digit amounts, a long address, long labels): no text may run into other text, past the
// column it belongs in or off the page, and every value must be printed whole. The documents are built by the generators' own
// document builders, so the labels are the real ones.

const MARGIN = 48;
const PAGE_WIDTH = 595.28;
const AREA = { left: MARGIN, right: PAGE_WIDTH - MARGIN, footerRuleY: MARGIN, footerBaselineY: MARGIN - 14 };

const D = (value: string) => new Prisma.Decimal(value);
const BIG = D(LONG.amount);
const DAY = new Date("2026-09-30T00:00:00Z");
const company: Who = { name: LONG.company, contact: LONG.name, rfid: LONG.rfid };
const person: Who = { name: LONG.name, contact: null, rfid: LONG.rfid };

/** One entry of every kind a statement lists, each for a twelve-digit amount. */
const entries: CashEntry[] = Object.values(LEGS).map((leg, i) => ({
  at: DAY,
  kind: leg.kind as EntryKind,
  section: leg.section,
  label: leg.label,
  amount: BIG,
  signedAmount: leg.sign < 0 ? BIG.neg() : BIG,
  investmentId: null,
  internalRef: LONG.internalRef,
  ledgerTransactionId: `tx-${i}`,
}));
const totals = Object.fromEntries(
  ["deposits", "depositsReversed", "chargesCovered", "deployed", "refunds", "refundsReturned", "payouts", "payoutsReturned", "withdrawals", "withdrawalsReturned", "capitalNet", "payoutsNet", "withdrawalsNet"].map((k) => [k, `-${LONG.amount}`]),
) as unknown as StatementTotals;
const correction = { version: 12, replacesIssuedOn: DAY };

async function checkStatement(doc: StatementDocument, mustShow: string[]) {
  const { result: bytes, runs } = await recordDrawnText(() => renderStatementPdf(doc, DAY));
  expect(bytes.length).toBeGreaterThan(0);
  expect(layoutProblems(runs, AREA)).toEqual([]);
  const printed = squash(runs.map((r) => r.text).join(""));
  for (const value of mustShow) expect(printed, value).toContain(squash(value));
  return runs;
}

/** Every label and value of the document's key-value rows, which must all print whole. */
const rowsOf = (doc: StatementDocument) => [...doc.details, ...doc.sections.flatMap((s) => (s.kind === "details" ? s.rows : []))].flatMap((r) => [r.label, r.value]);

describe("statements with the longest realistic values: nothing overlaps, nothing leaves its column, everything prints whole", () => {
  it("the account statement: a long totals label never runs into its amount", async () => {
    const doc = accountStatementDocument({ who: company, from: new Date("2021-09-30T00:00:00Z"), to: DAY, internalRef: LONG.internalRef, entries, totals, now: DAY });
    const runs = await checkStatement(doc, [...rowsOf(doc), ...entries.map((e) => e.label), `-${usd(BIG)}`]);
    // The reported case: the label and its amount on one line, the label wholly left of the amount, the amount at the right edge.
    // (The same words are also an entry's description in the table above; the totals label is the one in the left column.)
    const label = runs.find((r) => r.text === "Capital deployed into your investment" && r.x === MARGIN)!;
    const amount = runs.find((r) => r.page === label.page && r.y === label.y && r !== label)!;
    expect(right(label)).toBeLessThan(amount.x - 4);
    expect(right(amount)).toBeCloseTo(PAGE_WIDTH - MARGIN, 1);
  });

  it("the monthly statement (a corrected one, with the capital-held line)", async () => {
    const doc = monthlyStatementDocument({ who: company, period: { start: new Date("2026-09-01T00:00:00Z"), end: DAY }, entries, totals, held: BIG, now: DAY, correction });
    await checkStatement(doc, rowsOf(doc));
  });

  it("the quarterly and the annual statement (corrected, with earlier entries shown)", async () => {
    for (const statementKind of ["quarterly", "annual"] as const) {
      const doc = periodicStatementDocument({
        who: company,
        subject: { statementKind, periodStart: DAY, periodEnd: new Date("2026-12-29T00:00:00Z") },
        internalRef: LONG.internalRef,
        packageName: LONG.packageName,
        label: statementKind === "quarterly" ? "Investment quarter 4 of year 5" : "Investment year 5",
        showsEarlierEntries: true,
        entries,
        totals,
        held: BIG,
        now: DAY,
        correction,
      });
      await checkStatement(doc, rowsOf(doc));
    }
  });

  it("the maturity statement (an early exit reinvested into two investments)", async () => {
    const doc = maturityStatementDocument({
      who: company,
      internalRef: LONG.internalRef,
      packageName: LONG.packageName,
      startDate: new Date("2021-09-30T00:00:00Z"),
      endDate: DAY,
      earlyExit: true,
      originalMaturityDate: new Date("2031-09-30T00:00:00Z"),
      principal: BIG,
      deductions: BIG,
      paidOut: BIG,
      reinvested: BIG,
      reinvestedInto: [LONG.internalRef, "BX-1234567891"],
      paidProfit: BIG,
      now: DAY,
    });
    await checkStatement(doc, [...rowsOf(doc), doc.highlight!.value]);
  });

  it("the payout advice", async () => {
    const doc = payoutAdviceDocument({ who: company, internalRef: LONG.internalRef, packageName: LONG.packageName, payout: { netAmount: BIG, taxWithheld: BIG, paidDate: DAY, coveredFrom: DAY, coveredThrough: DAY }, now: DAY });
    await checkStatement(doc, [...rowsOf(doc), doc.highlight!.value]);
  });

  it("the investment confirmation", async () => {
    const doc = investmentConfirmationDocument({
      who: person,
      internalRef: LONG.internalRef,
      packageName: LONG.packageName,
      principal: BIG,
      tenure: "5 years",
      startDate: DAY,
      signedMaturityDate: new Date("2031-09-30T00:00:00Z"),
      payoutFrequency: "Half-yearly",
      roiRange: PREVIEW_SAMPLES.long["package.roiRange"],
      now: DAY,
    });
    await checkStatement(doc, [...rowsOf(doc), doc.highlight!.value]);
  });

  it("the withdrawal confirmation", async () => {
    const doc = withdrawalConfirmationDocument({ who: company, internalRef: LONG.internalRef, packageName: LONG.packageName, amount: BIG, paidDate: DAY, earlyExit: true, accountEnding: "6819", now: DAY });
    await checkStatement(doc, [...rowsOf(doc), doc.highlight!.value]);
  });

  it("the signing certificate (a company, two more signers with long role names, an IPv6 address)", async () => {
    const doc = signingCertificateDocument({
      who: company,
      internalRef: LONG.internalRef,
      agreementName: "Master Investment Management and Participation Agreement (Multi-Asset Fund, Individual and Corporate Investors)",
      envelopeId: "3f9c1c2e-8b7a-4d6e-9f10-2a3b4c5d6e7f",
      documentHash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      signedBy: LONG.name,
      signedAt: new Date("2026-09-30T23:59:59Z"),
      ipAddress: "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
      otherSignerRows: [
        { label: "Witness", value: `Yes – ${LONG.witness}, in the same signing session` },
        { label: "Second Witness or Legal Guardian of the Investor", value: `Yes – ${LONG.secondSigner}, in the same signing session` },
      ],
      now: DAY,
    });
    const runs = await checkStatement(doc, rowsOf(doc));
    // No template version line; the envelope reference closes "The agreement", after the fingerprint, in smaller grey text like a label.
    expect(runs.some((r) => /Template version|Version 12/.test(r.text))).toBe(false);
    const texts = runs.map((r) => r.text);
    const envelope = texts.indexOf("3f9c1c2e-8b7a-4d6e-9f10-2a3b4c5d6e7f");
    expect(envelope).toBeGreaterThan(texts.indexOf("a3bf4f1b2b0b822cd15d6c15b0f00a08"));
    expect(envelope).toBeLessThan(texts.indexOf("The signature"));
    const fingerprint = runs[texts.indexOf("9f86d081884c7d659a2feaa0c55ad015")];
    const reference = runs[envelope];
    const label = runs.find((r) => r.text === "Envelope reference")!;
    expect(reference.size).toBeLessThan(fingerprint.size);
    expect(reference.size).toBe(label.size);
    expect(reference.color).toEqual(label.color);
    expect(reference.color).not.toEqual(fingerprint.color);
  });
});

describe("the payment instructions with the longest realistic values", () => {
  it("nothing overlaps or leaves its column, and every bank detail prints whole", async () => {
    const data: PaymentInstructionsData = {
      investorName: LONG.company,
      contactName: LONG.name,
      packageName: LONG.packageName,
      amount: usd(BIG),
      alreadyReceived: { agreementAmount: usd(BIG), received: usd(D("12345678901.23")) },
      reference: LONG.internalRef,
      issuedOn: "30 September 2026",
      supportEmail: "support@example.test",
      notes: ["Send the exact amount shown, in US dollars, from a bank account in your own name."],
      bank: {
        bankName: "First Abu Dhabi Bank PJSC — Corporate and Investment Banking Division",
        accountName: "Investment Portal Client Money Account (Multi-Asset Fund Subscriptions)",
        accountNumber: "1234567890123456789012",
        iban: "AE070331234567890123456",
        swiftBic: "NBADAEAAXXX",
        achRoutingNumber: "021000021",
        fedwireRoutingNumber: "026009593",
        bankAddress: "First Abu Dhabi Bank Building, Khalifa Business Park 1, Al Qurm District, Sheikh Zayed bin Sultan Street",
        city: "Abu Dhabi",
        stateProvince: "Abu Dhabi Emirate",
        postalCode: "PO Box 6316",
        countryName: "United Arab Emirates",
        currency: "USD",
      },
    };
    const { runs } = await recordDrawnText(() => renderPaymentInstructionsPdf(data));
    expect(layoutProblems(runs, AREA)).toEqual([]);
    const printed = squash(runs.map((r) => r.text).join(""));
    for (const value of [data.investorName, data.contactName!, data.packageName, data.amount, data.reference, data.bank.bankName, data.bank.accountName, data.bank.accountNumber!, data.bank.iban!, data.bank.bankAddress, "Fedwire routing number"]) {
      expect(printed, value).toContain(squash(value));
    }
  });
});

describe("the agreement's stamped fields with the longest realistic values", () => {
  const templateBytes = () => readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));

  // Every value the real agreement prints (the builder's "long" preview samples, the long package name, the effective date) and the witness's name.
  const valueOf = (binding: string) => (binding === "package.name" ? LONG.packageName : binding === "agreement.effectiveDate" ? "30 September 2026" : PREVIEW_SAMPLES.long[binding]);
  const printedFields = AGREEMENT_FIELDS.filter((f) => !f.choices && (f.fillMode === "auto" || f.label === "Witness Name"));

  it("every value stays inside its own box, prints whole (never cut with an ellipsis), and no two overlap - the long address included", async () => {
    const renders: FieldRender[] = printedFields.map((f) => ({ kind: "text", page: f.page, position: positionFor(f), text: f.dataBinding ? valueOf(f.dataBinding) : LONG.witness, label: f.label }));
    for (const r of renders) expect(r.kind === "text" && r.text, r.kind === "text" ? r.label : "").toBeTruthy();
    const { runs } = await recordDrawnText(() => stampFields(templateBytes(), renders));
    const page = (await PDFDocument.load(templateBytes())).getPage(0).getSize();
    const boxOf = (f: (typeof printedFields)[number]) => positionToPdfBox(positionFor(f), page.width, page.height);
    // A line belongs to the box its start sits in: on or above the bottom edge, below the top.
    const inBox = (f: (typeof printedFields)[number]) => (r: DrawnText) => {
      const box = boxOf(f);
      return r.page === f.page - 1 && r.x >= box.x - 0.01 && r.x <= box.x + box.width && r.y >= box.y - 0.01 && r.y <= box.y + box.height;
    };

    for (const f of printedFields) {
      const box = boxOf(f);
      const own = runs.filter(inBox(f));
      // Each line starts and ends inside the box; its capitals stay under the box's top; a line sits on or above the box's bottom edge.
      for (const r of own) {
        expect(right(r), `${f.label}: "${r.text}" runs past the box`).toBeLessThanOrEqual(box.x + box.width + 0.01);
        expect(top(r), `${f.label}: "${r.text}" rises above the box`).toBeLessThanOrEqual(box.y + box.height + 0.5);
        expect(r.text.endsWith("…"), `${f.label} is cut short`).toBe(false);
        expect(r.size, `${f.label} is below the smallest legible size`).toBeGreaterThanOrEqual(6);
      }
      const value = f.dataBinding ? valueOf(f.dataBinding) : LONG.witness;
      expect(squash(own.map((r) => r.text).join("")), f.label).toBe(squash(value));
    }
    // Every line belongs to exactly one field, and no two lines anywhere overlap.
    for (const r of runs) expect(printedFields.filter((f) => inBox(f)(r)).map((f) => f.label), `"${r.text}"`).toHaveLength(1);
    for (let i = 0; i < runs.length; i += 1) {
      for (const b of runs.slice(i + 1)) {
        const a = runs[i];
        const overlaps = a.page === b.page && bottom(a) < top(b) && bottom(b) < top(a) && a.x < right(b) && b.x < right(a);
        expect(overlaps, `"${a.text}" overlaps "${b.text}"`).toBe(false);
      }
    }
  });

  it("the parties page's address, too long for one line, prints whole on two lines at 7pt rather than cut at 6pt", async () => {
    const f = AGREEMENT_FIELDS.find((s) => s.label === "Residential / Registered Address")!;
    const { runs } = await recordDrawnText(() => stampFields(templateBytes(), [{ kind: "text", page: f.page, position: positionFor(f), text: LONG.address, label: f.label }]));
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.size === 7)).toBe(true);
    expect(squash(runs.map((r) => r.text).join(""))).toBe(squash(LONG.address));
    // The lower line is written on the row's own line; the upper stays below the Tax ID row's line (measured at 426.5).
    expect(runs[1].y).toBeCloseTo(f.b.y, 1);
    expect(top(runs[0])).toBeLessThan(426.5);
  });
});
