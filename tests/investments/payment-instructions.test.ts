import { describe, expect, it } from "vitest";
import request from "supertest";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import * as packagesService from "../../src/packages/service";
import type { PackageBankDetailsInput } from "../../src/packages/schema";
import { createApprovedBusinessInvestor, createApprovedInvestor } from "../factories/users";
import { TEST_BANK_DETAILS, createBankDetailsActor, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { InvestmentStatus } from "../../src/generated/prisma/client";
import { assertEmbeddedFontsAreIntact } from "../helpers/pdfFontIntegrity";

// The document's house style: the brand typefaces (Inter for text, Source Serif 4 for headings), no picture logo (the letterhead is the
// product's name in text), on a single page.
async function assertBranded(bytes: Buffer) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  expect(doc.getPageCount()).toBe(1);
  const resources = doc.getPages()[0].node.Resources()!;
  const xObjects = resources.lookupMaybe(PDFName.of("XObject"), PDFDict);
  expect(xObjects?.entries() ?? []).toEqual([]);
  const fonts = resources.lookup(PDFName.of("Font"), PDFDict);
  const names = fonts.entries().map(([, ref]) => String((doc.context.lookup(ref as never, PDFDict).get(PDFName.of("BaseFont")) as PDFName).asString()));
  expect(names.some((n) => /Inter-Regular/.test(n))).toBe(true);
  expect(names.some((n) => /SourceSerif4/.test(n))).toBe(true);
  expect(names.some((n) => /Helvetica/.test(n))).toBe(false);
  // Every embedded font is whole — a corrupt subset prints blank letters while the text still reads back.
  expect(await assertEmbeddedFontsAreIntact(bytes)).toBe(3);
}

// A receiving account for a test: the generic one with only what a test cares about changed.
const account = (overrides: Partial<PackageBankDetailsInput>): PackageBankDetailsInput => ({ ...TEST_BANK_DETAILS, ...overrides });

// A package published with `bankDetails` (the generic account unless a test says otherwise), and an
// investment in it.
async function investmentFor(
  investorId: string,
  status: InvestmentStatus = "docs_signed",
  principal = "50000.00",
  bankDetails: PackageBankDetailsInput = TEST_BANK_DETAILS,
) {
  const { package: pkg } = await createPublishedPackageWithAllocations({ bankDetails });
  return createTestInvestment({ investorId, packageId: pkg.id, status, principal });
}

const download = (id: string, headers: Record<string, string>) =>
  request(app)
    .get(`/investments/${id}/payment-instructions`)
    .set(headers)
    .buffer(true)
    .parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });

describe("Payment instructions document", () => {
  it("generates a PDF for an individual investor with the reference, amount, package, bank details and the bank-charges note", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const bank = account({
      bankName: "Harbour Test Bank",
      accountName: "Alpha Receiving Ltd",
      accountNumber: "ACC-1122334455",
      bankAddress: "1 Harbour Road\nLondon",
      city: undefined,
    });
    const investment = await investmentFor(investorProfile.id, "docs_signed", "75000.50", bank);
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    const res = await download(investment.id, headers);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe(`attachment; filename="Investment-Portal-payment-instructions-${investment.internalRef}.pdf"`);
    expect(res.headers["cache-control"]).toMatch(/no-store/);

    const bytes = res.body as Buffer;
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBe(1);
    // Named as payment instructions, never as an invoice.
    expect(parsed.getTitle()).toBe("Payment Instructions");

    const text = await extractPdfText(bytes);
    // Long sentences wrap onto several drawn lines — read them as running text.
    const all = text.join(" ").replace(/\s+/g, " ");
    expect(text).toContain("Investment Portal"); // letterhead
    expect(text).toContain("Payment Instructions");
    expect(text).toContain(investorProfile.fullName);
    expect(text).toContain("Test Package");
    expect(text).toContain("USD 75,000.50");
    expect(text).toContain(investment.internalRef); // the payment reference
    expect(text).toContain("Harbour Test Bank");
    expect(text).toContain("ACC-1122334455");
    expect(text).toContain(bank.accountName);
    expect(all).toContain("1 Harbour Road, London");
    expect(all).toMatch(/may deduct charges along the way/);
    expect(all).toMatch(/not an invoice or a receipt/);
    // The only "invoice" wording is the disclaimer saying it isn't one.
    expect(all.match(/invoice/gi)).toHaveLength(1);
    // Where no ACH/Fedwire pair exists, the advice to choose between them is left out.
    expect(all).not.toMatch(/Fedwire/);
    await assertBranded(bytes);
  });

  it("generates a PDF for a business investor, addressed to the company with the contact beneath", async () => {
    const { user, investorProfile } = await createApprovedBusinessInvestor();
    const investment = await investmentFor(investorProfile.id);
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    const res = await download(investment.id, headers);
    expect(res.status).toBe(200);
    const text = await extractPdfText(res.body as Buffer);
    expect(text).toContain("Acme Holdings Ltd");
    expect(text).toContain(investorProfile.fullName); // contact person
    expect(text).toContain(investment.internalRef);
    expect(text).toContain("Company");
    await assertBranded(res.body as Buffer);
  });

  it("stays on one page in the fullest realistic case: a business with a shortfall, every bank line and every note", async () => {
    const { user, investorProfile } = await createApprovedBusinessInvestor();
    const investment = await investmentFor(
      investorProfile.id,
      "funding_shortfall",
      "50000.00",
      account({
        bankName: "Harbour Test Bank International",
        accountName: "Alpha Receiving Ltd",
        accountNumber: "US-000111",
        bankAddress: "1 Wall St",
        achRoutingNumber: "026073150",
        fedwireRoutingNumber: "026073008",
        city: "New York",
        stateProvince: "NY",
        postalCode: "10005",
        country: "US",
      }),
    );
    await prisma.investment.update({ where: { id: investment.id }, data: { amountReceived: "40000.00" } });

    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    await assertBranded(res.body as Buffer);
    // The reference stays prominent: it is drawn at the large size, alone in its own run.
    const text = await extractPdfText(res.body as Buffer);
    expect(text).toContain(investment.internalRef);
  });

  it("prints the whole bank address: city, state and postal code, and the country's name (not its code)", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(
      investorProfile.id,
      "docs_signed",
      "50000.00",
      account({ bankName: "US Test Bank", accountName: "Alpha Inc", accountNumber: "US-000111", bankAddress: "1 Wall St", city: "New York", stateProvince: "NY", postalCode: "10005", country: "US" }),
    );

    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    const all = (await extractPdfText(res.body as Buffer)).join(" ").replace(/\s+/g, " ");
    expect(all).toContain("1 Wall St, New York, NY 10005, United States");
  });

  it("shows both routing numbers, and the advice on which to use, when the account has both", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(
      investorProfile.id,
      "docs_signed",
      "50000.00",
      account({ bankName: "US Test Bank", accountName: "Alpha Inc", accountNumber: "US-000111", bankAddress: "1 Wall St", country: "US", achRoutingNumber: "026073150", fedwireRoutingNumber: "026073008" }),
    );

    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    const all = (await extractPdfText(res.body as Buffer)).join(" ").replace(/\s+/g, " ");
    expect(all).toContain("026073150");
    expect(all).toContain("026073008");
    expect(all).toMatch(/ACH for a domestic ACH transfer, Fedwire for a domestic wire/);
  });

  it("always carries the package's CURRENT bank details, even for an investment already shown the old account", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const { package: pkg } = await createPublishedPackageWithAllocations({
      bankDetails: account({ bankName: "Old Test Bank", accountName: "Alpha Old", accountNumber: "OLD-ACCOUNT-111", bankAddress: "Old Street" }),
    });
    const first = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status: "docs_signed", principal: "50000.00" });

    // The investor is shown the old account (it is recorded on the investment as last shown)...
    const shown = await request(app).get(`/investments/${first.id}/funding-instructions`).set(headers);
    expect(shown.body.bankDetails.accountNumber).toBe("OLD-ACCOUNT-111");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: first.id } })).fundingBankDetails).toMatchObject({ accountNumber: "OLD-ACCOUNT-111" });

    // ...then an admin changes the package's account.
    await packagesService.updatePackage(
      pkg.id,
      { bankDetails: account({ bankName: "New Test Bank", accountName: "Alpha New", accountNumber: "NEW-ACCOUNT-999", bankAddress: "New Street" }) },
      await createBankDetailsActor(),
    );

    // The PDF is the new account, and not the one the investor saw before.
    const res = await download(first.id, headers);
    const text = await extractPdfText(res.body as Buffer);
    expect(text).toContain("NEW-ACCOUNT-999");
    expect(text).toContain("New Test Bank");
    expect(text).not.toContain("OLD-ACCOUNT-111");
    expect(text).not.toContain("Old Test Bank");

    // The funding screen shows the same account, and the record on the investment follows what was last shown.
    const again = await request(app).get(`/investments/${first.id}/funding-instructions`).set(headers);
    expect(again.body.bankDetails.accountNumber).toBe("NEW-ACCOUNT-999");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: first.id } })).fundingBankDetails).toMatchObject({ accountNumber: "NEW-ACCOUNT-999" });

    // A brand-new investment in the same package sees the new account as well.
    const second = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status: "docs_signed", principal: "50000.00" });
    const res2 = await download(second.id, headers);
    const text2 = await extractPdfText(res2.body as Buffer);
    expect(text2).toContain("NEW-ACCOUNT-999");
    expect(text2).not.toContain("OLD-ACCOUNT-111");
  });

  it("is not decided by a stale record: a record that differs from the package is ignored and replaced", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const { package: pkg } = await createPublishedPackageWithAllocations({ bankDetails: account({ accountNumber: "CURRENT-ACCT-1" }) });
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status: "pending_funding", principal: "50000.00" });
    await prisma.investment.update({
      where: { id: investment.id },
      data: { fundingBankDetails: JSON.parse(JSON.stringify(account({ accountNumber: "STALE-ACCT-9" }))) },
    });

    const res = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(headers);
    expect(res.status).toBe(200);
    expect(res.body.bankDetails.accountNumber).toBe("CURRENT-ACCT-1");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).fundingBankDetails).toMatchObject({ accountNumber: "CURRENT-ACCT-1" });
  });

  it("asking for the document counts as being shown the instructions (records the details, docs_signed -> pending_funding)", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id);
    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(row.status).toBe("pending_funding");
    expect(row.fundingBankDetails).not.toBeNull();
  });

  it("is still available once funds have arrived (read-only), and changes nothing", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id, "active");
    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("active");
  });

  it("a draft investment has nothing to send yet (409)", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id, "draft");
    const res = await request(app).get(`/investments/${investment.id}/payment-instructions`).set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(409);
  });

  it("is ownership scoped: another investor gets a 404 and no document", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { user: other } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id);

    const res = await request(app).get(`/investments/${investment.id}/payment-instructions`).set(authHeaderFor(other.id, { roles: ["investor"] }));
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).not.toMatch(/pdf/);
    // Nothing was recorded or moved on the real owner's investment by the failed attempt.
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(row.status).toBe("docs_signed");
    expect(row.fundingBankDetails).toBeNull();
  });

  it("requires authentication", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id);
    const res = await request(app).get(`/investments/${investment.id}/payment-instructions`);
    expect(res.status).toBe(401);
  });

  it("prints Latin Extended names and addresses correctly (Turkish, Polish, Vietnamese), with line breaks handled", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { fullName: "İbrahim Şahin Łukasz" } });
    const investment = await investmentFor(
      investorProfile.id,
      "docs_signed",
      "50000.00",
      account({ bankName: "Bänk Tëst", accountName: "Investment Portal", accountNumber: "ACC-1", bankAddress: "Line one\r\nLine two\ttabbed\n\nƯớc Hà Nội", city: undefined, country: "VN" }),
    );

    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    const text = await extractPdfText(res.body as Buffer);
    expect(text).toContain("İbrahim Şahin Łukasz");
    expect(text.join(" ")).toContain("Line one, Line two tabbed, Ước Hà Nội, Vietnam");
    expect(text.join(" ").replace("Questions?", "")).not.toContain("?");
  });

  it("an Arabic-named investor still gets a correct document: the name is a plain gap, never question marks", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { fullName: "محمد علي" } });
    const investment = await investmentFor(investorProfile.id, "docs_signed", "60000.00");

    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    const text = (await extractPdfText(res.body as Buffer)).join(" ");
    expect(text).toContain("Shown in your Investment Portal account");
    expect(text).toContain(investment.internalRef);
    expect(text).toContain("USD 60,000.00");
    expect(text.replace("Questions?", "")).not.toContain("?");
  });

  it("refuses, in plain words, rather than approximate a payment detail it cannot print", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id, "docs_signed", "50000.00", account({ bankName: "بنك", accountName: "Investment Portal", accountNumber: "ACC-9", bankAddress: "1 Street" }));

    const res = await request(app).get(`/investments/${investment.id}/payment-instructions`).set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("UNSUPPORTED_CHARACTERS");
    expect(res.body.error.details.fields).toEqual(["Bank name"]);
    expect(res.body.error.message).toMatch(/still available in your Investment Portal account/);
    expect(res.body.error.message).not.toMatch(/WinAnsi|pdf-lib|font/i);
    // The on-screen instructions are unaffected.
    const screen = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(screen.status).toBe(200);
  });

  it("a shortfall investment asks only for the difference, and shows the full amount and what already arrived beside it", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id, "funding_shortfall", "50000.00");
    await prisma.investment.update({ where: { id: investment.id }, data: { amountReceived: "40000.00" } });

    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    const text = await extractPdfText(res.body as Buffer);
    const all = text.join(" ").replace(/\s+/g, " ");

    // The amount to send is the difference, in bold, under the label that says so.
    expect(text).toContain("Amount still to send");
    expect(text).toContain("USD 10,000.00");
    expect(text).not.toContain("Amount to transfer");
    // The agreement's figure and the received figure are there, labelled as such.
    expect(text).toContain("Agreement amount");
    expect(text).toContain("USD 50,000.00");
    expect(text).toContain("Already received");
    expect(text).toContain("USD 40,000.00");
    // And a plain sentence says the same, with the reference to use.
    expect(all).toMatch(/already received USD 40,000\.00 of your USD 50,000\.00 investment\. Please send only the remaining USD 10,000\.00, using the same payment reference/);
    expect(text).toContain(investment.internalRef);
  });

  it("an investment that hasn't received anything still asks for the full amount, under the original label", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id, "pending_funding", "50000.00");
    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    const text = await extractPdfText(res.body as Buffer);
    expect(text).toContain("Amount to transfer");
    expect(text).toContain("USD 50,000.00");
    expect(text).not.toContain("Already received");
    expect(text).not.toContain("Amount still to send");
  });

  it("posts nothing to the ledger and stores nothing", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const investment = await investmentFor(investorProfile.id);
    const docsBefore = await prisma.document.count();
    const res = await download(investment.id, authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    expect(await prisma.ledgerTransaction.count()).toBe(0);
    expect(await prisma.ledgerPosting.count()).toBe(0);
    expect(await prisma.document.count()).toBe(docsBefore);
  });
});
