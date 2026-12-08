import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import * as s3 from "../../src/lib/s3";
import { getObjectBytes } from "../../src/lib/s3";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import { createApprovedBusinessInvestor, createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createField, createRole, createTestTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { AE_ACCOUNT, AE_ADDRESS, createValidatedAccount, lastConfirmationCode } from "../factories/bank";

// The investor correcting the party details printed on their agreement while signing it. See
// CLAUDE.md's agreement-corrections entry: a correction is written to the investor's own record
// (never to the KYC records), the document re-merges from it, and the snapshot frozen at signing
// captures the corrected values.

const headers = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });

const BANK = { bankName: "Emirates NBD", country: "AE", iban: "AE070331234567890123456", swiftBic: "EBILAEAD" };

// One auto field per party detail the real agreement prints, plus the commercial terms, so a test
// can read every one of them back off the merged document.
async function createPartyTemplate() {
  const template = await createTestTemplate();
  const investorRole = await createRole(template.id, EsignRoleKey.investor, { required: true, signingOrder: 1 });
  const bindings = [
    "investor.fullName",
    "investor.nationalityOrJurisdiction",
    "investor.email",
    "investor.phone",
    "investor.address",
    "investor.primaryIdentityNumber",
    "investor.taxId",
    "investor.bankAccountSummary",
    "investor.nextOfKinSummary",
    "investment.principal",
    "package.payoutFrequency",
    "package.name",
    "investment.internalRef",
  ];
  let i = 0;
  for (const dataBinding of bindings) {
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

// An approved individual with a KYC-approved address/tax id, an identity document, next of kin and
// a bank account — every party detail has a starting value — and a draft investment with a
// pending envelope.
async function setup() {
  const { user, investorProfile, kycProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
  await prisma.kycProfile.update({ where: { id: kycProfile.id }, data: { taxId: "TAX-KYC-1", fullLegalName: "Aisha Rahman" } });
  await prisma.kycIndividualDetails.create({
    data: { kycProfileId: kycProfile.id, residentialAddress: "10 Verified Street, Dubai" },
  });
  await request(app)
    .patch("/investors/me/agreement-profile")
    .set(headers(user.id))
    .send({
      identityDocumentType: "passport",
      identityDocumentNumber: "P1111111",
      nextOfKin: { name: "Omar Rahman", relationship: "Brother", phone: "+971500000000" },
    })
    .expect(200);
  await createValidatedAccount(investorProfile.id, "Aisha Rahman", AE_ACCOUNT);

  const { template, signature } = await createPartyTemplate();
  const pkg = await createPublishedPackageWithAllocations();
  const commit = await request(app)
    .post("/investments")
    .set(headers(user.id))
    .send({
      packageId: pkg.package.id,
      principal: "50000.00",
      payoutFrequency: "yearly",
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
    })
    .expect(201);
  const investment = commit.body.investment as { id: string; internalRef: string };
  const start = await request(app).post(`/esign/investments/${investment.id}/envelope`).set(headers(user.id)).expect(200);
  return {
    user,
    investorProfile,
    kycProfile,
    template,
    signature,
    investment,
    envelopeId: start.body.envelope.id as string,
  };
}

async function loadRecord(investorId: string) {
  const investor = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorId } });
  const account = await prisma.investingAccount.findFirst({ where: { investorId } });
  return { investor, account };
}

const patchDetails = (userId: string, envelopeId: string, body: unknown) =>
  request(app).patch(`/esign/envelopes/${envelopeId}/party-details`).set(headers(userId)).send(body as object);

async function previewText(userId: string, envelopeId: string): Promise<string[]> {
  const res = await request(app).get(`/esign/envelopes/${envelopeId}/preview`).set(headers(userId)).expect(200);
  return extractPdfText(Buffer.from(res.body));
}

const signTyped = (userId: string, envelopeId: string, signatureFieldId: string) =>
  request(app)
    .post(`/esign/envelopes/${envelopeId}/sign`)
    .set(headers(userId))
    .send({ witnessPresent: false, values: [{ fieldId: signatureFieldId, signature: { method: "typed", text: "A. Rahman" } }] });

describe("Party details on the agreement — reading them", () => {
  it("returns exactly what the agreement will print, resolved from the investor's record and KYC", async () => {
    const { user, envelopeId } = await setup();
    const res = await request(app).get(`/esign/envelopes/${envelopeId}/party-details`).set(headers(user.id)).expect(200);
    const details = res.body.partyDetails;
    expect(details).toMatchObject({
      envelopeId,
      editable: true,
      partyType: "individual",
      fullName: "Aisha Rahman",
      phone: "+10000000000",
      nationality: "US",
      address: "10 Verified Street, Dubai",
      taxId: "TAX-KYC-1",
      identityDocumentType: "passport",
      identityDocumentNumber: "P1111111",
      nextOfKin: { name: "Omar Rahman", relationship: "Brother", phone: "+971500000000" },
      // The bank account shows masked: the whole IBAN is never returned.
      bankAccount: { legalName: "Aisha Rahman", details: { bankName: "Emirates NBD", accountReference: "••••3456" } },
    });
    expect(JSON.stringify(details)).not.toContain("AE070331234567890123456");
    // Email is the sign-in identity, so it is shown but never correctable, with a reason.
    expect(details.email).toMatch(/@/);
    expect(details.readOnlyFields.map((f: { field: string }) => f.field)).toEqual(["email"]);
    expect(details.readOnlyFields[0].reason).toMatch(/contact support/);
  });
});

describe("Party details on the agreement — correcting them while signing", () => {
  // Each correctable field: the request, what the investor's own record must then hold, and what
  // the re-merged document must print.
  const cases: {
    name: string;
    body: Record<string, unknown>;
    changed: string[];
    document: string[];
    record: (p: Awaited<ReturnType<typeof loadRecord>>) => void;
  }[] = [
    {
      name: "full name",
      body: { fullName: "Aisha Rahman-Khan" },
      changed: ["fullName"],
      document: ["Aisha Rahman-Khan"],
      record: (p) => expect(p.investor.fullName).toBe("Aisha Rahman-Khan"),
    },
    {
      name: "phone",
      body: { phone: "+971501234567" },
      changed: ["phone"],
      document: ["+971501234567"],
      record: (p) => expect(p.investor.phone).toBe("+971501234567"),
    },
    {
      name: "nationality",
      body: { nationality: "PK" },
      changed: ["nationality"],
      document: ["Pakistan"], // the agreement prints the country's name
      record: (p) => expect(p.investor.nationality).toBe("PK"),
    },
    {
      name: "address",
      body: { address: "22 Corrected Avenue, Abu Dhabi" },
      changed: ["address"],
      document: ["22 Corrected Avenue, Abu Dhabi"],
      record: (p) => expect(p.investor.address).toBe("22 Corrected Avenue, Abu Dhabi"),
    },
    {
      name: "tax id",
      body: { taxId: "TAX-CORRECTED-9" },
      changed: ["taxId"],
      document: ["TAX-CORRECTED-9"],
      record: (p) => expect(p.investor.taxId).toBe("TAX-CORRECTED-9"),
    },
    {
      name: "identity document number",
      body: { identityDocumentNumber: "P7654321" },
      changed: ["identityDocumentNumber"],
      document: ["P7654321"],
      record: (p) => expect(p.investor.identityDocumentNumber).toBe("P7654321"),
    },
    {
      name: "next of kin",
      body: { nextOfKin: { name: "Layla Rahman", relationship: "Sister" } },
      changed: ["nextOfKin"],
      document: ["Layla Rahman (Sister)"],
      record: (p) => expect(p.investor.nextOfKinName).toBe("Layla Rahman"),
    },
  ];

  it.each(cases)("correcting the $name updates the record and the re-merged document", async ({ body, changed, document, record }) => {
    const { user, investorProfile, envelopeId } = await setup();

    const res = await patchDetails(user.id, envelopeId, body);
    expect(res.status).toBe(200);
    expect(res.body.changed).toEqual(changed);

    record(await loadRecord(investorProfile.id));

    // The document re-merges from the corrected record.
    const text = await previewText(user.id, envelopeId);
    for (const expected of document) expect(text.some((run) => run.includes(expected))).toBe(true);

    // ...and the read endpoint agrees with what was just saved.
    const read = await request(app).get(`/esign/envelopes/${envelopeId}/party-details`).set(headers(user.id)).expect(200);
    expect(read.body.partyDetails).toEqual(res.body.partyDetails);
  });

  it("corrects several fields in one request, replacing only what was sent", async () => {
    const { user, envelopeId } = await setup();
    const res = await patchDetails(user.id, envelopeId, {
      fullName: "Aisha Al Rahman",
      address: "5 New Road, Sharjah",
      identityDocumentNumber: "P2222222",
    });
    expect(res.status).toBe(200);
    expect(res.body.changed.sort()).toEqual(["address", "fullName", "identityDocumentNumber"]);
    expect(res.body.partyDetails).toMatchObject({
      fullName: "Aisha Al Rahman",
      address: "5 New Road, Sharjah",
      identityDocumentNumber: "P2222222",
      phone: "+10000000000", // untouched
      taxId: "TAX-KYC-1", // untouched
    });
  });

  it("never touches the KYC records — what compliance approved stays as it was", async () => {
    const { user, kycProfile, envelopeId } = await setup();
    await patchDetails(user.id, envelopeId, {
      fullName: "A Different Name",
      nationality: "FR",
      address: "99 Elsewhere Lane",
      taxId: "TAX-OTHER",
    }).then((r) => expect(r.status).toBe(200));

    const kyc = await prisma.kycProfile.findUniqueOrThrow({ where: { id: kycProfile.id }, include: { individualDetails: true } });
    expect(kyc.fullLegalName).toBe("Aisha Rahman");
    expect(kyc.nationality).toBe("US");
    expect(kyc.taxId).toBe("TAX-KYC-1");
    expect(kyc.individualDetails?.residentialAddress).toBe("10 Verified Street, Dubai");
    expect(kyc.status).toBe("approved");
  });

  it("sending the value already on the agreement changes nothing and writes no audit entry", async () => {
    const { user, envelopeId } = await setup();
    const res = await patchDetails(user.id, envelopeId, { fullName: "Aisha Rahman", address: "10 Verified Street, Dubai" });
    expect(res.status).toBe(200);
    expect(res.body.changed).toEqual([]);
    expect(await prisma.auditLog.count({ where: { action: "agreement_details_corrected" } })).toBe(0);
  });

  it("rejects values that aren't valid for the field, and changes nothing", async () => {
    const { user, investorProfile, envelopeId } = await setup();
    for (const bad of [{ fullName: "   " }, { phone: "not a phone" }, { address: "" }, { identityDocumentNumber: "!!" }, {}]) {
      const res = await patchDetails(user.id, envelopeId, bad);
      expect(res.status).toBe(422);
    }
    const p = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } });
    expect(p.fullName).toBe("Aisha Rahman");
    expect(p.address).toBeNull();
  });
});

describe("Party details on the agreement — what cannot be corrected here", () => {
  it.each([
    ["the amount", { principal: "99999.00" }],
    // The commercial terms have their own endpoint (PATCH .../terms) — refused here so one value
    // can't be changed from two places.
    ["the payout frequency", { payoutFrequency: "quarterly" }],
    ["the tenure", { chosenTenureYears: 5 }],
    ["the package", { packageId: "6f1c9a4e-3b53-4d0e-9f7f-7f3a4f0c9b11" }],
    ["the package name", { packageName: "Gold" }],
    ["the agreement reference", { internalRef: "BX-1" }],
    ["the email address", { email: "someone-else@example.com" }],
    ["the investment status", { status: "active" }],
  ])("%s is rejected outright, not silently ignored, and nothing else in the request is applied", async (_name, terms) => {
    const { user, investorProfile, investment, envelopeId } = await setup();
    const before = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });

    // A valid correction alongside the forbidden field must not slip through either.
    const res = await patchDetails(user.id, envelopeId, { fullName: "Should Not Apply", ...terms });
    expect(res.status).toBe(422);

    const after = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(after).toEqual(before);
    const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } });
    expect(profile.fullName).toBe("Aisha Rahman");
    const user2 = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(user2.email).not.toBe("someone-else@example.com");
    expect(await prisma.auditLog.count({ where: { action: "agreement_details_corrected" } })).toBe(0);
  });

  it("the commercial terms and the derived fields come out of the document unchanged after a correction", async () => {
    const { user, investment, envelopeId } = await setup();
    await patchDetails(user.id, envelopeId, { fullName: "Aisha Al Rahman" }).then((r) => expect(r.status).toBe(200));
    const text = await previewText(user.id, envelopeId);
    expect(text).toContain("50,000.00");
    expect(text).toContain("Yearly");
    expect(text).toContain("Test Package");
    expect(text).toContain(investment.internalRef);
  });

  it("a company's signatory can correct their own name, phone, next of kin and bank account, but not the company's registered details", async () => {
    const { user, investorProfile } = await createApprovedBusinessInvestor({ fullName: "Sam Signatory" });
    await createPartyTemplate();
    const pkg = await createPublishedPackageWithAllocations();
    const commit = await request(app)
      .post("/investments")
      .set(headers(user.id))
      .send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true })
      .expect(201);
    const start = await request(app).post(`/esign/investments/${commit.body.investment.id}/envelope`).set(headers(user.id)).expect(200);
    const envelopeId = start.body.envelope.id as string;

    const read = await request(app).get(`/esign/envelopes/${envelopeId}/party-details`).set(headers(user.id)).expect(200);
    expect(read.body.partyDetails).toMatchObject({
      partyType: "business",
      nationality: "AE",
      address: "1 Business Bay, Dubai",
      identityDocumentNumber: "REG-998877",
    });
    expect(read.body.partyDetails.readOnlyFields.map((f: { field: string }) => f.field).sort()).toEqual(
      ["address", "email", "identityDocumentNumber", "identityDocumentType", "nationality", "taxId"].sort(),
    );

    const ok = await patchDetails(user.id, envelopeId, { fullName: "Samira Signatory", phone: "+971509999999" });
    expect(ok.status).toBe(200);
    expect(ok.body.changed.sort()).toEqual(["fullName", "phone"]);

    for (const locked of [{ address: "Elsewhere" }, { nationality: "FR" }, { taxId: "X-1" }, { identityDocumentNumber: "P123" }]) {
      const res = await patchDetails(user.id, envelopeId, { fullName: "Never Applied", ...locked });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/company's registered detail/);
      expect(res.body.error.details.fields).toEqual(Object.keys(locked));
    }

    const p = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } });
    expect(p.fullName).toBe("Samira Signatory"); // the rolled-back attempts left no trace
    expect(p.address).toBeNull();
    const company = await prisma.companyKyc.findFirstOrThrow({ where: { kycProfile: { investorId: investorProfile.id } } });
    expect(company.registeredAddress).toBe("1 Business Bay, Dubai");
  });
});

describe("Party details on the agreement — audit trail", () => {
  it("records who corrected what, when, and from what to what — one entry per correction", async () => {
    const { user, investment, envelopeId } = await setup();
    const before = new Date();
    const res = await patchDetails(user.id, envelopeId, { fullName: "Aisha Al Rahman", address: "5 New Road, Sharjah", identityDocumentNumber: "P2222222" });
    expect(res.status).toBe(200);

    const rows = await prisma.auditLog.findMany({ where: { action: "agreement_details_corrected" } });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.actor).toBe(user.id);
    expect(row.entity).toBe("investment");
    expect(row.entityId).toBe(investment.id);
    expect(row.ip).toBeTruthy();
    expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);

    const details = JSON.parse(row.details!);
    expect(details.envelopeId).toBe(envelopeId);
    // Whether the change touched an approved KYC case.
    expect(details.kycStatus).toBe("approved");
    const byField = Object.fromEntries(details.changes.map((c: { field: string }) => [c.field, c]));
    expect(byField.fullName).toEqual({ field: "fullName", from: "Aisha Rahman", to: "Aisha Al Rahman" });
    expect(byField.address).toEqual({ field: "address", from: "10 Verified Street, Dubai", to: "5 New Road, Sharjah" });
    // The permanent log keeps only the last four characters of an identity number, never the whole value.
    expect(byField.identityDocumentNumber).toEqual({ field: "identityDocumentNumber", from: "••••1111", to: "••••2222" });
    expect(row.details).not.toContain("P1111111");
    expect(row.details).not.toContain("P2222222");
    expect(Object.keys(byField).sort()).toEqual(["address", "fullName", "identityDocumentNumber"]);

    // A second correction is a second entry, and its "from" is the first one's "to".
    await patchDetails(user.id, envelopeId, { fullName: "Aisha Rahman" }).then((r) => expect(r.status).toBe(200));
    const all = await prisma.auditLog.findMany({ where: { action: "agreement_details_corrected" }, orderBy: { createdAt: "asc" } });
    expect(all).toHaveLength(2);
    expect(JSON.parse(all[1].details!).changes[0]).toEqual({ field: "fullName", from: "Aisha Al Rahman", to: "Aisha Rahman" });
  });

  it("a corrected tax id is audited by its last four characters only, and a short value shows none", async () => {
    const { user, envelopeId } = await setup();
    await patchDetails(user.id, envelopeId, { taxId: "TAX-CORRECTED-9" }).then((r) => expect(r.status).toBe(200));
    await patchDetails(user.id, envelopeId, { taxId: "123" }).then((r) => expect(r.status).toBe(200));
    const rows = await prisma.auditLog.findMany({ where: { action: "agreement_details_corrected" }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => JSON.parse(r.details!).changes[0])).toEqual([
      { field: "taxId", from: "••••YC-1", to: "••••ED-9" },
      { field: "taxId", from: "••••ED-9", to: "••••" },
    ]);
    for (const row of rows) expect(row.details).not.toMatch(/TAX-KYC-1|TAX-CORRECTED-9/);
  });

  it("a correction to next of kin is audited with the full before and after — and never carries a bank account", async () => {
    const { user, envelopeId } = await setup();
    await patchDetails(user.id, envelopeId, { nextOfKin: null }).then((r) => expect(r.status).toBe(200));
    const row = await prisma.auditLog.findFirstOrThrow({ where: { action: "agreement_details_corrected" } });
    const details = JSON.parse(row.details!);
    const byField = Object.fromEntries(details.changes.map((c: { field: string }) => [c.field, c]));
    expect(byField.nextOfKin.from).toMatchObject({ name: "Omar Rahman" });
    expect(byField.nextOfKin.to).toBeNull();
    expect(row.details).not.toContain("AE07");
    expect(row.details).not.toContain("bankAccount");
  });

  it("a bank-account correction is not applied here: it waits for the emailed code, then the document re-merges from it", async () => {
    const { user, investorProfile, envelopeId } = await setup();
    const before = await loadRecord(investorProfile.id);

    const res = await patchDetails(user.id, envelopeId, {
      accountHolder: { firstName: "Aisha", lastName: "Khan" },
      accountAddress: AE_ADDRESS,
      bankDetails: { ...BANK, iban: "AE070331234567890123456", bankName: "Mashreq" },
    });
    expect(res.status).toBe(200);
    expect(res.body.changed).toEqual([]); // nothing printed on the agreement changed yet
    expect(res.body.bankAccountChange.status).toBe("pending_confirmation");
    expect(res.body.partyDetails.pendingBankChange.id).toBe(res.body.bankAccountChange.change.id);
    expect((await loadRecord(investorProfile.id)).account).toEqual(before.account);
    const waiting = await previewText(user.id, envelopeId);
    expect(waiting.some((run) => run.includes("Mashreq"))).toBe(false);

    await request(app)
      .post(`/investors/me/bank-account/changes/${res.body.bankAccountChange.change.id}/confirm`)
      .set(headers(user.id))
      .send({ code: lastConfirmationCode(user.email) })
      .expect(200);
    const account = (await loadRecord(investorProfile.id)).account;
    expect(account).toMatchObject({ legalName: "Aisha Khan", firstName: "Aisha", lastName: "Khan" });
    const text = await previewText(user.id, envelopeId);
    for (const expected of ["Aisha Khan", "Mashreq", "IBAN AE070331234567890123456"]) expect(text.some((run) => run.includes(expected))).toBe(true);
  });
});

describe("Party details on the agreement — ownership and timing", () => {
  it("investor A cannot read or correct investor B's agreement details (404, nothing changed)", async () => {
    const a = await setup();
    const b = await setup();

    const read = await request(app).get(`/esign/envelopes/${b.envelopeId}/party-details`).set(headers(a.user.id));
    expect(read.status).toBe(404);
    const write = await patchDetails(a.user.id, b.envelopeId, { fullName: "Hijacked" });
    expect(write.status).toBe(404);

    const victim = await prisma.investorProfile.findUniqueOrThrow({ where: { id: b.investorProfile.id } });
    expect(victim.fullName).toBe("Aisha Rahman");
    const attacker = await prisma.investorProfile.findUniqueOrThrow({ where: { id: a.investorProfile.id } });
    expect(attacker.fullName).toBe("Aisha Rahman");
    expect(await prisma.auditLog.count({ where: { action: "agreement_details_corrected" } })).toBe(0);
  });

  it("requires authentication", async () => {
    const { envelopeId } = await setup();
    expect((await request(app).get(`/esign/envelopes/${envelopeId}/party-details`)).status).toBe(401);
    expect((await request(app).patch(`/esign/envelopes/${envelopeId}/party-details`).send({ fullName: "X Y" })).status).toBe(401);
  });

  it("after signing, nothing can be changed: 409, the record and the audit log are untouched, and the details read as not editable", async () => {
    const { user, investorProfile, signature, envelopeId } = await setup();
    await signTyped(user.id, envelopeId, signature.id).then((r) => expect(r.status).toBe(200));

    const res = await patchDetails(user.id, envelopeId, { fullName: "Too Late" });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe("This agreement has already been signed, so its details can no longer be changed.");

    const p = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } });
    expect(p.fullName).toBe("Aisha Rahman");
    expect(await prisma.auditLog.count({ where: { action: "agreement_details_corrected" } })).toBe(0);

    const read = await request(app).get(`/esign/envelopes/${envelopeId}/party-details`).set(headers(user.id)).expect(200);
    expect(read.body.partyDetails.editable).toBe(false);
  });
});

describe("Party details on the agreement — the snapshot frozen at signing", () => {
  it("captures the corrected values, and they match the signed document exactly", async () => {
    const { user, investment, signature, envelopeId } = await setup();
    await patchDetails(user.id, envelopeId, {
      fullName: "Aisha Al Rahman",
      phone: "+971501234567",
      nationality: "AE",
      address: "22 Corrected Avenue, Abu Dhabi",
      taxId: "TAX-CORRECTED-9",
      identityDocumentNumber: "P7654321",
      nextOfKin: { name: "Layla Rahman", relationship: "Sister" },
    }).then((r) => expect(r.status).toBe(200));

    await signTyped(user.id, envelopeId, signature.id).then((r) => expect(r.status).toBe(200));

    const snapshot = (await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).agreementPartySnapshot as Record<string, unknown>;
    expect(snapshot).toMatchObject({
      partyType: "individual",
      fullName: "Aisha Al Rahman",
      phone: "+971501234567",
      nationalityOrJurisdiction: "AE",
      address: "22 Corrected Avenue, Abu Dhabi",
      taxId: "TAX-CORRECTED-9",
      primaryIdentityNumber: "P7654321",
      identityDocumentNumber: "P7654321",
      nextOfKin: { name: "Layla Rahman", relationship: "Sister" },
      bankDetails: { legalName: "Aisha Rahman", details: { iban: "AE070331234567890123456" } },
    });

    // The signed PDF prints exactly the same values.
    const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
    const text = await extractPdfText(await getObjectBytes(envelope.finalPdfUrl!));
    for (const printed of ["Aisha Al Rahman", "+971501234567", "United Arab Emirates", "22 Corrected Avenue, Abu Dhabi", "TAX-CORRECTED-9", "P7654321", "Layla Rahman (Sister)"]) {
      expect(text).toContain(printed);
    }
    expect(text.some((t) => t.includes("IBAN AE070331234567890123456"))).toBe(true);
    // The recipient record names the signer as corrected.
    const recipient = await prisma.esignRecipient.findFirstOrThrow({ where: { envelopeId, role: "investor" } });
    expect(recipient.displayName).toBe("Aisha Al Rahman");

    // The investor's own investment response returns what they signed.
    const read = await request(app).get(`/investments/${investment.id}`).set(headers(user.id)).expect(200);
    expect(read.body.investment.agreementPartySnapshot).toMatchObject({ fullName: "Aisha Al Rahman", address: "22 Corrected Avenue, Abu Dhabi" });
  });

  it("changing the record after signing leaves the signed snapshot as it was", async () => {
    const { user, investment, investorProfile, signature, envelopeId } = await setup();
    await patchDetails(user.id, envelopeId, { fullName: "Aisha Al Rahman" }).then((r) => expect(r.status).toBe(200));
    await signTyped(user.id, envelopeId, signature.id).then((r) => expect(r.status).toBe(200));

    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { fullName: "Renamed Later", address: "Later Address" } });
    const snapshot = (await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).agreementPartySnapshot as Record<string, unknown>;
    expect(snapshot.fullName).toBe("Aisha Al Rahman");
    expect(snapshot.address).toBe("10 Verified Street, Dubai");
  });

  it("an uncorrected agreement snapshots the KYC-approved values, exactly as before", async () => {
    const { user, investment, signature, envelopeId } = await setup();
    await signTyped(user.id, envelopeId, signature.id).then((r) => expect(r.status).toBe(200));
    const snapshot = (await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).agreementPartySnapshot as Record<string, unknown>;
    expect(snapshot).toMatchObject({
      fullName: "Aisha Rahman",
      nationalityOrJurisdiction: "US",
      address: "10 Verified Street, Dubai",
      taxId: "TAX-KYC-1",
      primaryIdentityNumber: "P1111111",
    });
  });
});

describe("Party details on the agreement — a change racing the signature", () => {
  it("signing is refused, and nothing is signed, if the details change while the document is being prepared", async () => {
    const { user, investorProfile, investment, signature, envelopeId } = await setup();

    // The details change after the document has been merged but before the signature is written:
    // the PDF upload is the last thing signing does before it opens its transaction.
    const realPut = s3.putObject;
    const spy = vi.spyOn(s3, "putObject").mockImplementation(async (...args) => {
      await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { fullName: "Changed Mid Signing" } });
      return realPut(...args);
    });
    let res;
    try {
      res = await signTyped(user.id, envelopeId, signature.id);
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/details changed while your agreement was being prepared/);
    const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } });
    expect(envelope.status).toBe("pending");
    expect(envelope.finalPdfUrl).toBeNull();
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(inv.status).toBe("draft");
    expect(inv.agreementPartySnapshot).toBeNull();

    // Signing again, now that nothing is moving, captures the new value.
    await signTyped(user.id, envelopeId, signature.id).then((r) => expect(r.status).toBe(200));
    const signed = (await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).agreementPartySnapshot as Record<string, unknown>;
    expect(signed.fullName).toBe("Changed Mid Signing");
  });
});

describe("Party details on the agreement — the nationality is a country code", () => {
  it("refuses free text and aliases, changes nothing, and accepts a code in any case", async () => {
    const { user, envelopeId, investorProfile } = await setup();
    for (const bad of ["Pakistani", "Pakistan", "UK", "Emirati", ""]) {
      const res = await patchDetails(user.id, envelopeId, { nationality: bad });
      expect(res.status, JSON.stringify(bad)).toBe(422);
    }
    expect((await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } })).nationality).toBe("US");
    expect((await patchDetails(user.id, envelopeId, { nationality: "ae" })).status).toBe(200);
    expect((await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } })).nationality).toBe("AE");
  });
});
