import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes, putObject } from "../../src/lib/s3";
import * as adminService from "../../src/esign/adminService";
import { findChoice, getPdfPageCount, stampFields } from "../../src/esign/pdf";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import { createApprovedInvestor } from "../factories/users";
import { publishTestTemplate } from "../factories/esign";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { authHeaderFor } from "../helpers/auth";
import { AE_ACCOUNT, ensureValidatedAccount } from "../factories/bank";
import { extractPdfText } from "../helpers/pdfText";
import { AGREEMENT_FIELDS, box, positionFor } from "../../scripts/lib/agreementTemplateFields";
import { drawnOutlines, drawnTextRuns, pageContentText } from "../helpers/pdfContent";
import { ESIGN_DATA_BINDINGS, MergeContext, isKnownDataBinding } from "../../src/esign/merge";
import { PayoutFrequency } from "../../src/generated/prisma/client";
import { AGREEMENT_TEXT_SIZE_PT } from "../../src/esign/pdf";

// Smoke test against the REAL draft agreement (tests/fixtures/agreement-template.pdf — the
// actual "Master Investment Management and Participation Agreement" draft from legal, per the
// task instruction to use it for development and testing). A minimal but real subset of its
// measured field coordinates (see scripts/dev-esign-template.ts for the full 27-field
// configuration used in local dev) — enough to prove the engine genuinely works against the
// real 15-page document, not just a synthetic stand-in.
async function registerRealTemplate() {
  const pdfPath = join(__dirname, "..", "fixtures", "agreement-template.pdf");
  const pdfBytes = readFileSync(pdfPath);
  const objectKey = `esign/templates/real-fixture-${Date.now()}.pdf`;
  await putObject(objectKey, pdfBytes, "application/pdf");

  const { template } = await adminService.registerTemplate("00000000-0000-0000-0000-000000000000", {
    name: PRIMARY_AGREEMENT_TEMPLATE_NAME,
    objectKey,
  });

  const { role: investorRole } = await adminService.createTemplateRole(template.id, {
    roleKey: EsignRoleKey.investor,
    required: true,
    signingOrder: 1,
  });

  // Cover page (1): investor name. Parties page (3): email. Execution page (15): investor
  // signature — the same coordinates scripts/dev-esign-template.ts uses, measured directly off
  // this exact PDF via pdfjs-dist (not guessed).
  await adminService.createField(template.id, {
    templateRoleId: investorRole.id,
    type: "full_name",
    fillMode: "auto",
    dataBinding: "investor.fullName",
    page: 1,
    position: { xFrac: 0.2932, yFrac: 0.5199, widthFrac: 0.3102, heightFrac: 0.0143 },
    required: true,
  });
  await adminService.createField(template.id, {
    templateRoleId: investorRole.id,
    type: "email",
    fillMode: "auto",
    dataBinding: "investor.email",
    page: 3,
    position: { xFrac: 0.4682, yFrac: 0.4653, widthFrac: 0.4267, heightFrac: 0.0143 },
    required: true,
  });
  await adminService.createField(template.id, {
    templateRoleId: investorRole.id,
    type: "signature",
    fillMode: "signature",
    label: "Investor Signature",
    page: 15,
    position: { xFrac: 0.2352, yFrac: 0.4795, widthFrac: 0.294, heightFrac: 0.0309 },
    required: true,
  });

  await publishTestTemplate(template.id);
  return template;
}

describe("E-sign against the real draft agreement PDF (tests/fixtures/agreement-template.pdf)", () => {
  it("the real 15-page document previews and signs successfully", async () => {
    const template = await registerRealTemplate();

    const { user, investorProfile } = await createApprovedInvestor();
    await request(app)
      .patch("/investors/me/agreement-profile")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({
        identityDocumentType: "passport",
        identityDocumentNumber: "P1112223",
      })
      .expect(200);
    await ensureValidatedAccount(user.id, AE_ACCOUNT);

    const pkg = await createPublishedPackageWithAllocations();
    const commitRes = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({
        packageId: pkg.package.id,
        principal: "50000.00",
        payoutFrequency: "yearly",
        professionalDeclarationAccepted: true,
        disclaimerAccepted: true,
      });
    expect(commitRes.status).toBe(201);
    const investment = commitRes.body.investment;

    const startRes = await request(app)
      .post(`/esign/investments/${investment.id}/envelope`)
      .set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(startRes.status).toBe(200);
    expect(startRes.body.envelope.templateId).toBe(template.id);
    const envelopeId = startRes.body.envelope.id;
    const signatureField = startRes.body.fields.find((f: { fillMode: string }) => f.fillMode === "signature");

    const previewRes = await request(app)
      .get(`/esign/envelopes/${envelopeId}/preview`)
      .set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(previewRes.status).toBe(200);
    const previewBytes = Buffer.from(previewRes.body);
    expect(await getPdfPageCount(previewBytes)).toBe(15);

    const signRes = await request(app)
      .post(`/esign/envelopes/${envelopeId}/sign`)
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({
        witnessPresent: false,
        values: [{ fieldId: signatureField.id, signature: { method: "typed", text: investorProfile.fullName } }],
      });
    expect(signRes.status).toBe(200);
    expect(signRes.body.envelope.status).toBe("completed");

    const completed = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
    const finalBytes = await getObjectBytes(completed.finalPdfUrl!);
    expect(await getPdfPageCount(finalBytes)).toBe(15);

    const updatedInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(updatedInvestment.status).toBe("docs_signed");
  });
});

// ---------------------------------------------------------------------------------------------
// The real agreement's full field layout (scripts/lib/agreementTemplateFields.ts — the very same
// configuration scripts/dev-esign-template.ts seeds), proven against the real PDF: nothing a
// person is likely to type gets cut short, and no two fields collide.
// ---------------------------------------------------------------------------------------------

async function registerFullRealTemplate() {
  const pdfBytes = readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));
  const objectKey = `esign/templates/real-full-${Date.now()}.pdf`;
  await putObject(objectKey, pdfBytes, "application/pdf");
  const { template } = await adminService.registerTemplate("00000000-0000-0000-0000-000000000000", {
    name: PRIMARY_AGREEMENT_TEMPLATE_NAME,
    objectKey,
  });
  const { role: investorRole } = await adminService.createTemplateRole(template.id, { roleKey: EsignRoleKey.investor, required: true, signingOrder: 1 });
  const { role: witnessRole } = await adminService.createTemplateRole(template.id, { roleKey: EsignRoleKey.witness, required: false, signingOrder: 2 });
  for (const spec of AGREEMENT_FIELDS) {
    await adminService.createField(template.id, {
      templateRoleId: spec.role === "investor" ? investorRole.id : witnessRole.id,
      type: spec.type,
      label: spec.label,
      fillMode: spec.fillMode,
      dataBinding: spec.dataBinding,
      page: spec.page,
      position: positionFor(spec),
      required: spec.required,
    });
  }
  await publishTestTemplate(template.id);
  return template;
}

describe("The real agreement's field layout", () => {
  const LONG_WITNESS_NAME = "Alexandra Konstantinopoulou-Ross"; // 32 characters
  const LONG_ADDRESS = "Flat 1204, Marina Gate Tower 2, Dubai Marina, Dubai, UAE"; // 56 characters

  it("a long witness name is printed in full on the signed agreement", async () => {
    await registerFullRealTemplate();
    const { user, investorProfile, kycProfile } = await createApprovedInvestor();
    await prisma.kycIndividualDetails.create({ data: { kycProfileId: kycProfile.id, residentialAddress: LONG_ADDRESS } });
    await request(app)
      .patch("/investors/me/agreement-profile")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({
        identityDocumentType: "passport",
        identityDocumentNumber: "P1112223",
      })
      .expect(200);
    await ensureValidatedAccount(user.id, AE_ACCOUNT);

    const pkg = await createPublishedPackageWithAllocations();
    const commit = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true })
      .expect(201);
    const start = await request(app)
      .post(`/esign/investments/${commit.body.investment.id}/envelope`)
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .expect(200);
    const envelopeId = start.body.envelope.id as string;
    const fields = start.body.fields as { id: string; label: string }[];
    const byLabel = (label: string) => fields.find((f) => f.label === label)!.id;

    const sign = await request(app)
      .post(`/esign/envelopes/${envelopeId}/sign`)
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({
        witnessPresent: true,
        values: [
          { fieldId: byLabel("Investor Signature"), signature: { method: "typed", text: investorProfile.fullName } },
          { fieldId: byLabel("Witness Name"), value: LONG_WITNESS_NAME },
          { fieldId: byLabel("Witness Signature"), signature: { method: "typed", text: "A. Konstantinopoulou-Ross" } },
        ],
      });
    expect(sign.status).toBe(200);

    const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
    const text = await extractPdfText(await getObjectBytes(envelope.finalPdfUrl!));
    // Whole, not cut short with an ellipsis.
    expect(text).toContain(LONG_WITNESS_NAME);
    // The address prints in full in both places it appears: on one line on the parties page, and
    // wrapped over several lines in the signature block (the words are all there, in order).
    expect(text.filter((t) => t === LONG_ADDRESS)).toHaveLength(1);
    const wrapped = text.slice(text.indexOf(LONG_ADDRESS) + 1).filter((t) => LONG_ADDRESS.includes(t.trim()) && t.trim().length > 4);
    expect(wrapped.join(" ")).toBe(LONG_ADDRESS);
  });

  it("the old 65pt witness box did clip a long name (so this fix is what prevents it)", async () => {
    const templateBytes = readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));
    const stamp = async (widthPt: number) =>
      extractPdfText(
        await stampFields(templateBytes, [
          { kind: "text", page: 15, position: box(200, 147.7, widthPt, 12), text: LONG_WITNESS_NAME, label: "Witness Name" },
        ]),
      );
    expect(await stamp(65)).not.toContain(LONG_WITNESS_NAME);
    expect(await stamp(118)).toContain(LONG_WITNESS_NAME);
  });

  it("no two fields on a page overlap, and none runs past the page's text area or into the company column", () => {
    for (const a of AGREEMENT_FIELDS) {
      // The right edge of the agreement's own text; the company signature column starts at 322.5 on the execution page.
      expect(a.b.x + a.b.w, a.label).toBeLessThanOrEqual(561);
      if (a.page === 15 && a.b.y < 440 && a.b.x < 300) expect(a.b.x + a.b.w, a.label).toBeLessThanOrEqual(322.5);
      for (const b of AGREEMENT_FIELDS) {
        if (a === b || a.page !== b.page) continue;
        const overlaps = a.b.x < b.b.x + b.b.w && b.b.x < a.b.x + a.b.w && a.b.y < b.b.y + b.b.h && b.b.y < a.b.y + a.b.h;
        expect(overlaps, `${a.label} overlaps ${b.label}`).toBe(false);
      }
    }
  });

  it("the witness name box is wide enough for a long name and the witness signature has room beneath it", () => {
    const name = AGREEMENT_FIELDS.find((f) => f.label === "Witness Name")!;
    const signature = AGREEMENT_FIELDS.find((f) => f.label === "Witness Signature")!;
    expect(name.b.w).toBeGreaterThanOrEqual(110);
    expect(signature.b.w).toBeGreaterThanOrEqual(100);
    expect(signature.b.y + signature.b.h).toBeLessThanOrEqual(name.b.y); // directly beneath, not overlapping
  });
});

// ---------------------------------------------------------------------------------------------
// Corrections from reviewing a real signed agreement: the amount once, the investor's actual
// choices on the execution page, a blank agreement reference, and values at a readable size.
// ---------------------------------------------------------------------------------------------

async function signRealAgreement(options: { payoutFrequency?: string; packageName?: string; payoutCadence?: PayoutFrequency } = {}) {
  await registerFullRealTemplate();
  const { user, investorProfile, kycProfile } = await createApprovedInvestor();
  await prisma.kycIndividualDetails.create({ data: { kycProfileId: kycProfile.id, residentialAddress: "Flat 1, Marina Gate, Dubai" } });
  await request(app)
    .patch("/investors/me/agreement-profile")
    .set(authHeaderFor(user.id, { roles: ["investor"] }))
    .send({
      identityDocumentType: "passport",
      identityDocumentNumber: "P1112223",
    })
    .expect(200);
    await ensureValidatedAccount(user.id, AE_ACCOUNT);
  const pkg = await createPublishedPackageWithAllocations({
    ...(options.packageName && { name: options.packageName }),
    // A package offers the cadence of the categories it allocates to; the default category is yearly.
    ...(options.payoutCadence && { categoryId: (await createCategory({ payoutCadence: options.payoutCadence })).id }),
  });
  const commit = await request(app)
    .post("/investments")
    .set(authHeaderFor(user.id, { roles: ["investor"] }))
    .send({
      packageId: pkg.package.id,
      principal: "50000.00",
      payoutFrequency: options.payoutFrequency ?? "yearly",
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
    })
    .expect(201);
  const investment = commit.body.investment as { id: string; internalRef: string };
  const start = await request(app)
    .post(`/esign/investments/${investment.id}/envelope`)
    .set(authHeaderFor(user.id, { roles: ["investor"] }))
    .expect(200);
  const envelopeId = start.body.envelope.id as string;
  const signatureId = (start.body.fields as { id: string; label: string }[]).find((f) => f.label === "Investor Signature")!.id;
  await request(app)
    .post(`/esign/envelopes/${envelopeId}/sign`)
    .set(authHeaderFor(user.id, { roles: ["investor"] }))
    .send({ witnessPresent: false, values: [{ fieldId: signatureId, signature: { method: "typed", text: investorProfile.fullName } }] })
    .expect(200);
  const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
  const bytes = await getObjectBytes(envelope.finalPdfUrl!);
  return { bytes, text: await extractPdfText(bytes), investment, pkg, user };
}

describe("A signed real agreement", () => {
  it("shows the amount once on each page that has it — the template already prints the currency", async () => {
    const { text } = await signRealAgreement();
    // The cover and the execution page: the figure alone, twice in all.
    expect(text.filter((t) => t === "50,000.00")).toHaveLength(2);
    expect(text.some((t) => t.includes("USD 50,000"))).toBe(false);
  });

  // The option words the template prints on the execution page, measured glyph by glyph off the PDF
  // (scripts/lib/agreementTemplateFields.ts); a mark must sit exactly round the chosen word.
  const wordBox = (label: string, value: string) => AGREEMENT_FIELDS.find((f) => f.label === label)!.choices!.find((c) => c.value === value)!;
  const outlineRoundWord = (outline: { x: number; width: number }, word: { x: number; w: number }) => {
    expect(outline.x).toBeCloseTo(word.x - 1.5, 0);
    expect(outline.width).toBeCloseTo(word.w + 3, 0);
  };
  const byRow = (outlines: { x: number; y: number; width: number; height: number }[]) => [...outlines].sort((a, b) => b.y - a.y);

  it("records the package and the payout frequency by outlining the chosen option's own printed word, drawing nothing over the list", async () => {
    const { bytes, text } = await signRealAgreement({ payoutFrequency: "yearly", packageName: "Gold" });
    const outlines = await drawnOutlines(bytes, 14);
    expect(outlines).toHaveLength(2);
    // Package row (baseline 613.1): round "Gold"; payout row (baseline 549.1): round "Annual" — the value "Yearly".
    const [pkgOutline, payoutOutline] = byRow(outlines);
    outlineRoundWord(pkgOutline, wordBox("Selected Package (execution)", "Gold"));
    outlineRoundWord(payoutOutline, wordBox("Payout Frequency (execution)", "Yearly"));
    expect(pkgOutline.y).toBeCloseTo(613.1 - 3, 0);
    expect(payoutOutline.y).toBeCloseTo(549.1 - 3, 0);
    // No value text is drawn on that page for either row: the package name is on the cover only, and the
    // frequency is shown by the outline alone.
    expect((await drawnTextRuns(bytes, 14)).map((r) => r.text)).not.toContain("Gold");
    // The word "Gold" appears once more than on the blank template: the cover's blank. (The template's own
    // option list prints it too, as a run of its own.)
    const templateText = await extractPdfText(readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf")));
    expect(text.filter((t) => t === "Gold")).toHaveLength(templateText.filter((t) => t === "Gold").length + 1);
    expect(text.filter((t) => t === "Yearly")).toHaveLength(0);
  });

  it("outlines a different option for a different choice — the outline follows the value, not the row", async () => {
    const { bytes } = await signRealAgreement({ payoutFrequency: "quarterly", payoutCadence: PayoutFrequency.quarterly, packageName: "Multi-Asset Fund" });
    const [pkgOutline, payoutOutline] = byRow(await drawnOutlines(bytes, 14));
    outlineRoundWord(pkgOutline, wordBox("Selected Package (execution)", "Multi-Asset Fund"));
    outlineRoundWord(payoutOutline, wordBox("Payout Frequency (execution)", "Quarterly"));
  });

  it("a package the list does not print gets no outline (the cover names it in full); the payout frequency still does", async () => {
    const { bytes, text } = await signRealAgreement({ payoutFrequency: "half_yearly", payoutCadence: PayoutFrequency.half_yearly, packageName: "UK Gold Balanced Fund" });
    const outlines = await drawnOutlines(bytes, 14);
    expect(outlines).toHaveLength(1);
    outlineRoundWord(outlines[0], wordBox("Payout Frequency (execution)", "Half-Yearly"));
    expect(text.filter((t) => t === "UK Gold Balanced Fund")).toHaveLength(1); // the cover's blank
    // Nothing at all is drawn on the execution page's package row: the only outline on the page is the payout
    // row's (above), and the name is in the text exactly once (the cover), not written again over the list.
    expect(text.filter((t) => t.includes("Balanced"))).toHaveLength(1);
  });

  it("the catalogue's 'INVESTMENT PORTAL MULTI-ASSET FUND' is outlined round the printed 'Multi-Asset Fund', and nothing is written over the list", async () => {
    const { bytes, text } = await signRealAgreement({ packageName: "INVESTMENT PORTAL MULTI-ASSET FUND" });
    const outlines = await drawnOutlines(bytes, 14);
    expect(outlines).toHaveLength(2); // the package row and the payout row
    outlineRoundWord(byRow(outlines)[0], wordBox("Selected Package (execution)", "Multi-Asset Fund"));
    // The name is written once — in the cover's own blank — and never again over the execution page's list.
    expect(text.filter((t) => t === "INVESTMENT PORTAL MULTI-ASSET FUND")).toHaveLength(1);
  });

  it("package names match a printed word on the whole name only — tolerant of case, hyphens and the company prefix, never of extra words", () => {
    const choices = positionFor(AGREEMENT_FIELDS.find((f) => f.label === "Selected Package (execution)")!).choices!;
    const selects = (name: string) => findChoice(choices, name)?.value;
    expect(selects("INVESTMENT PORTAL MULTI-ASSET FUND")).toBe("Multi-Asset Fund");
    expect(selects("Multi Asset Fund")).toBe("Multi-Asset Fund");
    expect(selects("multi–asset  fund")).toBe("Multi-Asset Fund"); // en dash, double space
    expect(selects("Investment Portal Gold")).toBe("Gold");
    expect(selects("  platinum ")).toBe("Platinum");
    // A different product whose name merely contains a printed word is NOT recorded as that word.
    expect(selects("UK Gold Balanced Fund")).toBeUndefined();
    expect(selects("Gold Plus")).toBeUndefined();
    expect(selects("Multi-Asset")).toBeUndefined();
    expect(selects("Investment Portal")).toBeUndefined();
    expect(selects("")).toBeUndefined();
  });

  it("every payout frequency an investment can hold is printed in the template's list, so its choice can always be marked", () => {
    const payoutField = AGREEMENT_FIELDS.find((f) => f.label === "Payout Frequency (execution)")!;
    for (const freq of Object.values(PayoutFrequency)) {
      const value = ESIGN_DATA_BINDINGS["package.payoutFrequency"].resolve({ investment: { payoutFrequency: freq } } as unknown as MergeContext);
      expect(value, freq).not.toBeNull();
      expect(payoutField.choices!.some((c) => c.value === value), `${freq} -> ${value}`).toBe(true);
    }
  });

  it("the lock-in period is written into the row's own blank, not over anything", async () => {
    const { bytes } = await signRealAgreement();
    // The factory's fixed-tenure package: the blank is filled with its tenure.
    expect((await drawnTextRuns(bytes, 14)).some((r) => /year/.test(r.text))).toBe(true);
    expect(AGREEMENT_FIELDS.find((f) => f.label === "Lock-In Period")!.choices).toBeUndefined();
  });

  it("leaves the cover's effective date entirely blank — the investor writes it by hand", async () => {
    const { bytes } = await signRealAgreement();
    // Nothing is bound to it, in any form: no day, month or date field sits on the cover's date row (y 443.2, x 174.5-216.4).
    expect(AGREEMENT_FIELDS.some((f) => f.dataBinding?.startsWith("agreement.effective") && f.page === 1)).toBe(false);
    expect(AGREEMENT_FIELDS.some((f) => f.page === 1 && f.b.y >= 440 && f.b.y <= 460)).toBe(false);
    expect(isKnownDataBinding("agreement.effectiveDay")).toBe(false);
    expect(isKnownDataBinding("agreement.effectiveMonth")).toBe(false);
    // And nothing on the signed cover reads as a date or a day/month number.
    const runs = (await drawnTextRuns(bytes, 0)).map((r) => r.text);
    expect(runs.some((t) => /\d{4}-\d{2}-\d{2}/.test(t) || /^\d{2}$/.test(t))).toBe(false);
  });

  it("leaves the agreement's own reference blank — the payment reference is not printed on it", async () => {
    const { text, investment } = await signRealAgreement();
    expect(investment.internalRef).toMatch(/^BX-\d+$/);
    expect(text.some((t) => t.includes(investment.internalRef))).toBe(false);
  });

  it("the payment reference still appears where it belongs: the funding instructions and the payment instructions", async () => {
    const { investment, user } = await signRealAgreement();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const funding = await request(app).get(`/investments/${investment.id}/funding-instructions`).set(headers).expect(200);
    expect(funding.body.reference).toBe(investment.internalRef);
    const pdf = await request(app)
      .get(`/investments/${investment.id}/payment-instructions`)
      .set(headers)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(await extractPdfText(pdf.body as Buffer)).toContain(investment.internalRef);
  });

  it("the real layout has no field for the agreement reference", () => {
    expect(AGREEMENT_FIELDS.some((f) => f.dataBinding === "investment.internalRef")).toBe(false);
    expect(AGREEMENT_FIELDS.some((f) => f.label.startsWith("Agreement Reference"))).toBe(false);
    // The amount boxes start after the printed "USD ".
    expect(AGREEMENT_FIELDS.find((f) => f.label === "Investment Amount (cover)")!.b.x).toBeGreaterThanOrEqual(199);
    expect(AGREEMENT_FIELDS.find((f) => f.label === "Investment Amount (execution)")!.b.x).toBeGreaterThanOrEqual(233);
  });

  it("the bank account rows start where every other value on their page starts, not in the label column", () => {
    const spec = (label: string) => AGREEMENT_FIELDS.find((f) => f.label === label)!;
    // Parties page: the value column is at 278.7; execution page: at 210.5 (the blanks' own left edge).
    expect(spec("Bank Account for Distributions (parties)").b.x).toBe(spec("Email Address").b.x);
    expect(spec("Investor Bank Account (execution)").b.x).toBe(spec("Target ROI Range").b.x);
    for (const label of ["Bank Account for Distributions (parties)", "Investor Bank Account (execution)"]) {
      expect(spec(label).b.x + spec(label).b.w, label).toBeLessThanOrEqual(561);
    }
  });
});

describe("The agreement's own printed wording is never covered", () => {
  const templatePdf = () => readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));

  it("no field is configured to paint over the template, and a signed agreement adds no white fill on any page", async () => {
    for (const spec of AGREEMENT_FIELDS) expect(Object.keys(positionFor(spec)), spec.label).not.toContain("coversPrintedText");
    const { bytes } = await signRealAgreement({ packageName: "Silver" });
    const whiteFills = async (b: Uint8Array | Buffer, page: number) => ((await pageContentText(b, page)).match(/1 1 1 rg/g) ?? []).length;
    for (let page = 0; page < 15; page++) expect(await whiteFills(bytes, page), `page ${page + 1}`).toBe(await whiteFills(templatePdf(), page));
  });

  it("the signed agreement still carries the template's own drawing operations, untouched, on the pages that hold values", async () => {
    const { bytes } = await signRealAgreement({ packageName: "Silver" });
    for (const page of [0, 2, 14]) expect(await pageContentText(bytes, page)).toContain(await pageContentText(templatePdf(), page));
  });

  it("the only rows a value sits on top of printed words are the two option lists, and those draw nothing but an outline", () => {
    // Measured off the PDF glyph by glyph: every other value box sits on blanks (underscores) only.
    const overPrintedWords = AGREEMENT_FIELDS.filter((f) => f.choices).map((f) => f.label).sort();
    expect(overPrintedWords).toEqual(["Payout Frequency (execution)", "Selected Package (execution)"]);
  });
});

describe("Merged values are printed at the agreement's own size", () => {
  const templateBytes = () => readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));
  const FIELD_HEIGHT = 12; // every value box on the real agreement

  async function stampOne(text: string, widthPt: number, extra: Record<string, unknown> = {}) {
    const blank = await (await import("pdf-lib")).PDFDocument.create();
    blank.addPage([595.3, 841.9]);
    const out = await stampFields(await blank.save(), [
      { kind: "text", page: 1, position: { ...box(140, 400, widthPt, FIELD_HEIGHT), ...extra }, text, label: "Test field" },
    ]);
    return drawnTextRuns(out);
  }

  it("a value in a 12pt row is drawn at 10pt — the agreement's body text size — not 7.8pt", async () => {
    expect(AGREEMENT_TEXT_SIZE_PT).toBe(10);
    const [run] = await stampOne("Aisha Rahman", 200);
    expect(run.size).toBe(10);
  });

  it("an explicit size on a field still wins", async () => {
    const [run] = await stampOne("Aisha Rahman", 200, { fontSizePt: 8 });
    expect(run.size).toBe(8);
  });

  it("a value too wide for its box is shrunk to fit, never printed larger, and never cut while it still fits at 6pt or more", async () => {
    const address = "Flat 1204, Marina Gate Tower 2, Dubai Marina, Dubai, UAE"; // the real address row is 282pt wide
    const [run] = await stampOne(address, 250);
    expect(run.text).toBe(address); // whole — not truncated
    expect(run.size).toBeLessThan(10);
    expect(run.size).toBeGreaterThanOrEqual(6);
  });

  it("nothing that fit at the old size is now cut short: every value the old 7.8pt default printed whole is still printed whole", async () => {
    // Widths chosen around the boundary: fits at 7.8pt but not at 10pt.
    const text = "Emirates NBD - AE070331234567890123456 - EBILAEAD";
    for (const widthPt of [190, 200, 230]) {
      const [run] = await stampOne(text, widthPt);
      expect(run.text).toBe(text);
      expect(run.size).toBeLessThanOrEqual(10);
    }
  });

  it("a value too long even at 6pt is ended with an ellipsis rather than run off the box (the one case that is still cut)", async () => {
    const [run] = await stampOne("An extremely long value that simply cannot be made to fit into a narrow field on the page", 90);
    expect(run.size).toBe(6);
    const full = "An extremely long value that simply cannot be made to fit into a narrow field on the page";
    expect(run.text.startsWith("An extremely")).toBe(true);
    expect(run.text.length).toBeLessThan(full.length); // cut, and ended with an ellipsis
  });

  it("the template's field text is legible: a value is at least as large as the row's own 10pt body text unless it had to shrink", async () => {
    const { bytes } = await signRealAgreement();
    // Values drawn onto the real template by the standard-font path: the amount is short, so it is at full size.
    const runs = (await drawnTextRuns(bytes, 0)).concat(await drawnTextRuns(bytes, 14));
    const amount = runs.filter((r) => r.text === "50,000.00");
    expect(amount).toHaveLength(2);
    for (const r of amount) expect(r.size).toBe(10);
  });
});

// ---------------------------------------------------------------------------------------------
// Long values on the real layout. A value that doesn't fit one line wraps (where the page has free
// space under the row) instead of shrinking; the bank account line is the one payouts depend on.
// ---------------------------------------------------------------------------------------------
describe("Long values on the real agreement's layout", () => {
  const BANK = "Alexandra Konstantinopoulou-Ross — Emirates National Bank of Dubai PJSC — IBAN AE070331234567890123456 — SWIFT EBILAEADXXX";
  const ADDRESS = "Apartment 1204, Marina Gate Tower 2, Dubai Marina, Dubai, United Arab Emirates, PO Box 12345";

  // Stamped on a blank page so the only text drawn is the value itself.
  async function stampSpec(label: string, text: string) {
    const spec = AGREEMENT_FIELDS.find((f) => f.label === label)!;
    const blank = await (await import("pdf-lib")).PDFDocument.create();
    blank.addPage([595.3, 841.9]);
    const out = await stampFields(await blank.save(), [{ kind: "text", page: 1, position: positionFor(spec), text, label }]);
    return { spec, runs: await drawnTextRuns(out) };
  }
  // The em dash is drawn as its Windows-1252 byte, so compare with dashes removed.
  const dashless = (t: string) => t.replace(/[—]/g, "").replace(/\s+/g, " ").trim();
  const joined = (runs: { text: string }[]) => runs.map((r) => r.text).join(" ").replace(/\s+/g, " ");

  it("the bank account line on the parties page starts at the value column and wraps onto a second line at the full 10pt, whole", async () => {
    const realistic = [
      "Test Investor — Emirates NBD — IBAN AE070331234567890123456 — SWIFT EBILAEAD",
      "Muhammad Maaz Khan — Meezan Bank Limited — IBAN PK36SCBL0000001123456702 — SWIFT MEZNPKKA",
    ];
    for (const text of realistic) {
      const { spec, runs } = await stampSpec("Bank Account for Distributions (parties)", text);
      expect(runs.length).toBeGreaterThan(1);
      expect(runs.every((r) => r.size === 10)).toBe(true);
      expect(dashless(joined(runs))).toBe(dashless(text));
      expect(spec.b.x + spec.b.w).toBeLessThanOrEqual(561);
    }
    // An extreme line (a very long legal name and bank name) still prints whole on the two lines the page
    // has room for; it only shrinks to do so.
    const { runs } = await stampSpec("Bank Account for Distributions (parties)", BANK);
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.every((r) => r.size >= 7 && r.size < 10)).toBe(true);
    expect(dashless(joined(runs))).toBe(dashless(BANK));
  });

  it("an IBAN is never split from its label: lines break between the parts of the bank line", async () => {
    const { runs } = await stampSpec("Bank Account for Distributions (parties)", BANK);
    expect(runs.some((r) => r.text.startsWith("IBAN AE070331234567890123456"))).toBe(true);
  });

  it("the execution page's bank line runs from the blank's own left edge to the text area's right edge; it cannot wrap at full size, so a long line shrinks", async () => {
    const typical = "Test Investor — Emirates NBD — IBAN AE070331234567890123456 — SWIFT EBILAEAD";
    const { spec, runs } = await stampSpec("Investor Bank Account (execution)", typical);
    expect(spec.b.x).toBe(210.5);
    expect(spec.b.x + spec.b.w).toBeGreaterThanOrEqual(560);
    expect(runs).toHaveLength(1);
    expect(runs[0].size).toBeGreaterThanOrEqual(8);
    expect(dashless(runs[0].text)).toBe(dashless(typical));
    // A longer realistic line is still whole, just smaller (the Beneficiary row is 16pt below: no room for a second line).
    const longer = "Muhammad Maaz Khan — Meezan Bank Limited — IBAN PK36SCBL0000001123456702 — SWIFT MEZNPKKA";
    const l = await stampSpec("Investor Bank Account (execution)", longer);
    expect(l.runs).toHaveLength(1);
    expect(l.runs[0].size).toBeGreaterThanOrEqual(6);
    expect(dashless(l.runs[0].text)).toBe(dashless(longer));
    // A line too long even at 6pt is no longer cut: it takes two 6.5pt lines inside the row, the lower on the row's own line, whole.
    const extreme = await stampSpec("Investor Bank Account (execution)", BANK);
    expect(extreme.runs).toHaveLength(2);
    expect(extreme.runs.every((r) => r.size === 6.5)).toBe(true);
    expect(dashless(joined(extreme.runs))).toBe(dashless(BANK));
  });

  it("a long address wraps whole at 10pt in the signature block", async () => {
    const { runs } = await stampSpec("Investor Address (signature block)", ADDRESS);
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.every((r) => r.size === 10)).toBe(true);
    expect(joined(runs)).toBe(ADDRESS);
  });

  it("a long email and a long name wrap whole at 10pt in the signature block", async () => {
    const email = "alexandra.konstantinopoulou-ross@very-long-company-name.co.uk";
    const e = await stampSpec("Investor Email (signature block)", email);
    expect(e.runs.map((r) => r.text).join("")).toBe(email);
    expect(e.runs.every((r) => r.size === 10)).toBe(true);
    const n = await stampSpec("Investor Name (signature block)", "Alexandra Konstantinopoulou-Ross");
    expect(n.runs.every((r) => r.size === 10)).toBe(true);
  });

  it("wrapped boxes stay inside the free space: nothing overlaps another field or the template's own rows", () => {
    // Bottom edges measured off the template: the parties page's RECITALS heading tops out at 346.3,
    // the execution page's "FOR THE INVESTOR" band at 452.4, and the witness row at 159.7.
    const box = (label: string) => AGREEMENT_FIELDS.find((f) => f.label === label)!.b;
    expect(box("Bank Account for Distributions (parties)").y).toBeGreaterThan(346.3);
    expect(box("Beneficiary / Next of Kin (execution)").y).toBeGreaterThan(452.4);
    expect(box("Investor Email (signature block)").y).toBeGreaterThan(159.7);
  });
});
