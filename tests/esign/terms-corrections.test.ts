import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import * as s3 from "../../src/lib/s3";
import { getObjectBytes } from "../../src/lib/s3";
import { EsignRoleKey, PayoutFrequency } from "../../src/generated/prisma/client";
import { createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createField, createRole, createTestTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";
import { AE_ACCOUNT, ensureValidatedAccount } from "../factories/bank";
import { extractPdfText } from "../helpers/pdfText";

// The investor correcting the commercial terms printed on their agreement while signing it:
// payout frequency, and the lock-in period on a package where they choose it. It updates the
// investment itself through the SAME code the terms step (PATCH /investments/:id) uses, and the
// document re-merges from the investment. The amount is view-only here.

const headers = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });

async function createTermsTemplate() {
  const template = await createTestTemplate();
  const investorRole = await createRole(template.id, EsignRoleKey.investor, { required: true, signingOrder: 1 });
  let i = 0;
  for (const dataBinding of ["investment.principal", "package.payoutFrequency", "package.lockInPeriod", "package.name"]) {
    await createField(template.id, {
      templateRoleId: investorRole.id,
      type: "textbox",
      fillMode: "auto",
      dataBinding,
      label: dataBinding,
      page: 1,
      required: false,
      position: { xFrac: 0.05, yFrac: 0.03 + i * 0.06, widthFrac: 0.85, heightFrac: 0.03 },
    });
    i += 1;
  }
  const signature = await createField(template.id, {
    templateRoleId: investorRole.id,
    type: "signature",
    fillMode: "signature",
    label: "Investor Signature",
    page: 2,
    required: true,
  });
  return { template, signature };
}

// A package whose categories pay quarterly and yearly (so both are valid choices, and half-yearly
// is not), fixed tenure unless `dynamic`.
async function packageOffering(dynamic = false) {
  const quarterly = await createCategory({ payoutCadence: PayoutFrequency.quarterly });
  const yearly = await createCategory({ payoutCadence: PayoutFrequency.yearly });
  return createPublishedPackageWithAllocations({
    isDynamic: dynamic,
    tenureYears: dynamic ? undefined : 3,
    allocations: [
      { categoryId: quarterly.id, weight: "0.5000" },
      { categoryId: yearly.id, weight: "0.5000" },
    ],
  });
}

async function setup(options: { dynamic?: boolean } = {}) {
  const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
  await request(app)
    .patch("/investors/me/agreement-profile")
    .set(headers(user.id))
    .send({
      identityDocumentType: "passport",
      identityDocumentNumber: "P1111111",
    })
    .expect(200);
  await ensureValidatedAccount(user.id, AE_ACCOUNT);

  const { signature } = await createTermsTemplate();
  const pkg = await packageOffering(options.dynamic ?? false);
  const commit = await request(app)
    .post("/investments")
    .set(headers(user.id))
    .send({
      packageId: pkg.package.id,
      principal: "50000.00",
      payoutFrequency: "yearly",
      ...(options.dynamic ? { chosenTenureYears: 2 } : {}),
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
    })
    .expect(201);
  const investment = commit.body.investment as { id: string; internalRef: string };
  const start = await request(app).post(`/esign/investments/${investment.id}/envelope`).set(headers(user.id)).expect(200);
  return { user, investorProfile, pkg, signature, investment, envelopeId: start.body.envelope.id as string };
}

const patchTerms = (userId: string, envelopeId: string, body: unknown) =>
  request(app).patch(`/esign/envelopes/${envelopeId}/terms`).set(headers(userId)).send(body as object);

const getTerms = (userId: string, envelopeId: string) =>
  request(app).get(`/esign/envelopes/${envelopeId}/terms`).set(headers(userId));

async function previewText(userId: string, envelopeId: string): Promise<string[]> {
  const res = await request(app).get(`/esign/envelopes/${envelopeId}/preview`).set(headers(userId)).expect(200);
  return extractPdfText(Buffer.from(res.body));
}

const signTyped = (userId: string, envelopeId: string, signatureFieldId: string) =>
  request(app)
    .post(`/esign/envelopes/${envelopeId}/sign`)
    .set(headers(userId))
    .send({ witnessPresent: false, values: [{ fieldId: signatureFieldId, signature: { method: "typed", text: "A. Rahman" } }] });

describe("Agreement terms — reading them", () => {
  it("shows what the agreement prints, what can be changed, and why the amount can't", async () => {
    const { user, pkg, envelopeId } = await setup();
    const res = await getTerms(user.id, envelopeId).expect(200);
    const terms = res.body.terms;
    expect(terms).toMatchObject({
      envelopeId,
      editable: true,
      packageName: pkg.package.name,
      amount: { currency: "USD" },
      payoutFrequency: "yearly",
      tenureEditable: false,
      chosenTenureYears: null,
      fixedTenureYears: 3,
      tenureRange: { min: 1, max: 5 },
    });
    expect(Number(terms.amount.value)).toBe(50000);
    expect([...terms.payoutOptions].sort()).toEqual(["quarterly", "yearly"]);

    const reasons = Object.fromEntries(terms.readOnlyFields.map((f: { field: string; reason: string }) => [f.field, f.reason]));
    expect(Object.keys(reasons).sort()).toEqual(["amount", "packageName", "tenure"]);
    // The amount's reason says why, in plain words, and where to change it instead.
    expect(reasons.amount).toMatch(/payment reference and payment instructions are prepared from it/);
    expect(reasons.amount).toMatch(/go back to the step where you chose your amount and terms/);
  });

  it("a dynamic package lets the investor correct the lock-in period, so it isn't read-only", async () => {
    const { user, envelopeId } = await setup({ dynamic: true });
    const terms = (await getTerms(user.id, envelopeId).expect(200)).body.terms;
    expect(terms).toMatchObject({ tenureEditable: true, chosenTenureYears: 2, fixedTenureYears: null });
    expect(terms.readOnlyFields.map((f: { field: string }) => f.field)).toEqual(["amount", "packageName"]);
  });

  it("is ownership scoped: another investor's envelope is a 404, for reading and for correcting", async () => {
    const { envelopeId, investment } = await setup();
    const { user: other } = await createApprovedInvestor();
    expect((await getTerms(other.id, envelopeId)).status).toBe(404);
    expect((await patchTerms(other.id, envelopeId, { payoutFrequency: "quarterly" })).status).toBe(404);
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(row.payoutFrequency).toBe("yearly");
  });
});

describe("Agreement terms — correcting them while signing", () => {
  it("correcting the payout frequency updates the investment itself and the re-merged document", async () => {
    const { user, investment, envelopeId } = await setup();
    expect(await previewText(user.id, envelopeId)).toContain("Yearly");

    const res = await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly" });
    expect(res.status).toBe(200);
    expect(res.body.changed).toEqual(["payoutFrequency"]);
    expect(res.body.terms.payoutFrequency).toBe("quarterly");

    // The investment row is what changed — exactly what the terms step would have written.
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(row.payoutFrequency).toBe("quarterly");
    // ...and its own read agrees.
    const read = await request(app).get(`/investments/${investment.id}`).set(headers(user.id)).expect(200);
    expect(read.body.investment.payoutFrequency).toBe("quarterly");

    const text = await previewText(user.id, envelopeId);
    expect(text).toContain("Quarterly");
    expect(text).not.toContain("Yearly");
  });

  it("correcting the lock-in period on a dynamic package updates the investment and the document", async () => {
    const { user, investment, envelopeId } = await setup({ dynamic: true });
    expect(await previewText(user.id, envelopeId)).toContain("2 years (Investor Choice)");

    const res = await patchTerms(user.id, envelopeId, { chosenTenureYears: 4 });
    expect(res.status).toBe(200);
    expect(res.body.changed).toEqual(["chosenTenureYears"]);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).chosenTenureYears).toBe(4);
    expect(await previewText(user.id, envelopeId)).toContain("4 years (Investor Choice)");
  });

  it("corrects both terms in one request", async () => {
    const { user, envelopeId } = await setup({ dynamic: true });
    const res = await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly", chosenTenureYears: 5 });
    expect(res.status).toBe(200);
    expect([...res.body.changed].sort()).toEqual(["chosenTenureYears", "payoutFrequency"]);
  });

  it("writes an audit entry with who, and each term's before and after — and none when nothing changed", async () => {
    const { user, investment, envelopeId } = await setup();
    // Sending what is already there changes nothing and writes nothing.
    const same = await patchTerms(user.id, envelopeId, { payoutFrequency: "yearly" });
    expect(same.status).toBe(200);
    expect(same.body.changed).toEqual([]);
    expect(await prisma.auditLog.count({ where: { action: "agreement_terms_corrected" } })).toBe(0);

    await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly" }).then((r) => expect(r.status).toBe(200));
    const entries = await prisma.auditLog.findMany({ where: { action: "agreement_terms_corrected" } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: user.id, entity: "investment", entityId: investment.id });
    expect(entries[0].ip).toBeTruthy();
    expect(JSON.parse(entries[0].details!)).toMatchObject({
      envelopeId,
      changes: [{ field: "payoutFrequency", from: "yearly", to: "quarterly" }],
    });
  });

  it("the signed document prints the corrected terms", async () => {
    const { user, signature, envelopeId } = await setup({ dynamic: true });
    await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly", chosenTenureYears: 3 }).then((r) => expect(r.status).toBe(200));
    await signTyped(user.id, envelopeId, signature.id).then((r) => expect(r.status).toBe(200));

    const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
    const text = await extractPdfText(await getObjectBytes(envelope.finalPdfUrl!));
    expect(text).toContain("Quarterly");
    expect(text).toContain("3 years (Investor Choice)");
  });
});

describe("Agreement terms — invalid corrections are refused by the same rules as the terms step", () => {
  // Each case is sent to the agreement AND to PATCH /investments/:id; both must refuse it the same
  // way (same status, same error details), proving there is one rule, not two.
  it.each([
    ["a payout frequency the package doesn't offer", { payoutFrequency: "half_yearly" }, false],
    ["a payout frequency that isn't one at all", { payoutFrequency: "weekly" }, false],
    ["a tenure on a fixed-tenure package", { chosenTenureYears: 2 }, false],
    ["a tenure outside the valid range", { chosenTenureYears: 9 }, true],
    ["a fractional tenure", { chosenTenureYears: 2.5 }, true],
  ])("%s", async (_name, body, dynamic) => {
    const { user, investment, envelopeId } = await setup({ dynamic });
    const before = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });

    const onAgreement = await patchTerms(user.id, envelopeId, body);
    const onTermsStep = await request(app).patch(`/investments/${investment.id}`).set(headers(user.id)).send(body);

    expect(onAgreement.status).toBe(422);
    expect(onTermsStep.status).toBe(422);
    expect(onAgreement.body.error.details).toEqual(onTermsStep.body.error.details);
    expect(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).toEqual(before);
    expect(await prisma.auditLog.count({ where: { action: "agreement_terms_corrected" } })).toBe(0);
  });

  it("names the package's own options when a payout frequency isn't offered", async () => {
    const { user, envelopeId } = await setup();
    const res = await patchTerms(user.id, envelopeId, { payoutFrequency: "half_yearly" });
    expect(res.body.error.details).toMatchObject({ field: "payoutFrequency" });
    expect([...res.body.error.details.allowed].sort()).toEqual(["quarterly", "yearly"]);
  });

  it("an empty request is refused", async () => {
    const { user, envelopeId } = await setup();
    expect((await patchTerms(user.id, envelopeId, {})).status).toBe(422);
  });

  it("a failed correction changes nothing, even the valid part of the same request", async () => {
    const { user, investment, envelopeId } = await setup();
    const res = await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly", chosenTenureYears: 2 });
    expect(res.status).toBe(422); // a tenure is refused on a fixed-tenure package
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).payoutFrequency).toBe("yearly");
  });
});

describe("Agreement terms — what cannot be corrected here", () => {
  it("the amount is refused with a reason the investor can read, saying where to change it", async () => {
    const { user, investment, envelopeId } = await setup();
    const before = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });

    // A valid correction alongside the amount must not slip through either.
    const res = await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly", principal: "99999.00" });
    expect(res.status).toBe(422);
    const message = JSON.stringify(res.body.error.details);
    expect(message).toMatch(/go back to the step where you chose your amount and terms/);
    // Written for the person: no field names, routes or enum strings in the sentence.
    expect(message).not.toMatch(/principal|PATCH|\/investments|pending_funding/);

    expect(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).toEqual(before);
  });

  it.each([
    ["the package name", { packageName: "Gold" }, /start a new investment/],
    ["the package", { packageId: "6f1c9a4e-3b53-4d0e-9f7f-7f3a4f0c9b11" }, /start a new investment/],
    ["the agreement reference", { internalRef: "BX-1" }, /reference number is issued by the company/],
    ["the investment status", { status: "active" }, /Only the payout frequency/],
    ["anything else", { amountReceived: "1.00", agentId: "x" }, /./],
  ])("%s is rejected outright, not silently ignored", async (_name, body, reason) => {
    const { user, investment, envelopeId } = await setup();
    const before = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    const res = await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly", ...body });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error.details)).toMatch(reason);
    expect(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).toEqual(before);
  });

  it("the amount is unchanged by a terms correction, and so is the reference", async () => {
    const { user, investment, envelopeId } = await setup();
    const before = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly" }).then((r) => expect(r.status).toBe(200));
    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after.principal.toString()).toBe(before.principal.toString());
    expect(after.internalRef).toBe(before.internalRef);
    expect(after.packageId).toBe(before.packageId);
  });

  it("the amount can still be changed where it belongs — the terms step — and the open agreement follows it", async () => {
    const { user, investment, envelopeId } = await setup();
    await request(app).patch(`/investments/${investment.id}`).set(headers(user.id)).send({ principal: "75000.00" }).expect(200);
    const text = await previewText(user.id, envelopeId);
    expect(text).toContain("75,000.00");
    expect((await getTerms(user.id, envelopeId)).body.terms.amount.value).toMatch(/^75000/);
  });
});

describe("Agreement terms — after signing", () => {
  it("is refused (409), changes nothing and writes no audit entry", async () => {
    const { user, investment, signature, envelopeId } = await setup();
    await signTyped(user.id, envelopeId, signature.id).then((r) => expect(r.status).toBe(200));
    const before = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });

    const res = await patchTerms(user.id, envelopeId, { payoutFrequency: "quarterly" });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/already been signed/);
    expect(await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).toEqual(before);
    expect(await prisma.auditLog.count({ where: { action: "agreement_terms_corrected" } })).toBe(0);

    // Reading still works, and says nothing is editable any more.
    const read = await getTerms(user.id, envelopeId).expect(200);
    expect(read.body.terms.editable).toBe(false);
  });
});

describe("Agreement terms — a change racing the signature", () => {
  it("signing is refused, and nothing is signed, if the terms change while the document is being prepared", async () => {
    const { user, investment, signature, envelopeId } = await setup();

    // The terms step changes the amount after the document was merged but before the signature is
    // written: the PDF upload is the last thing signing does before it opens its transaction.
    const realPut = s3.putObject;
    const spy = vi.spyOn(s3, "putObject").mockImplementation(async (...args) => {
      await prisma.investment.update({ where: { id: investment.id }, data: { principal: "80000.00" } });
      return realPut(...args);
    });
    let res;
    try {
      res = await signTyped(user.id, envelopeId, signature.id);
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/terms of your investment changed while your agreement was being prepared/);
    const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
    expect(envelope.status).toBe("pending");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("draft");

    // Signing again, with nothing moving, prints the new amount.
    await signTyped(user.id, envelopeId, signature.id).then((r) => expect(r.status).toBe(200));
    const signed = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
    expect(await extractPdfText(await getObjectBytes(signed.finalPdfUrl!))).toContain("80,000.00");
  });
});
