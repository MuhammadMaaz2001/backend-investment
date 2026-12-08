import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createApprovedBusinessInvestor, createApprovedInvestor, createUser } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createSignableTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";
import { AE_ADDRESS, AE_BANK_DETAILS, KE_ADDRESS, KE_BANK_DETAILS, createValidatedAccount, lastConfirmationCode } from "../factories/bank";

// What the agreement requires of an investor, where that is enforced, and that the currency is
// never asked for. The bank-account items are the same for every country (investors/bank/evaluate.ts): only an EMPTY required detail is named.
// See CLAUDE.md.

const headers = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });

const BANK = AE_BANK_DETAILS;
const IDENTITY = { identityDocumentType: "passport", identityDocumentNumber: "P1234567" };
const COMPLETE_CHANGE = { accountHolder: { firstName: "Aisha", lastName: "Rahman" }, accountAddress: AE_ADDRESS, bankDetails: BANK };

type Missing = { key: string; label: string; fields: string[]; message: string };

const patchProfile = (userId: string, body: object) =>
  request(app).patch("/investors/me/agreement-profile").set(headers(userId)).send(body);
const missingKeys = (body: { requirements: { missing: Missing[] } }) => body.requirements.missing.map((m) => m.key);
const accountFor = (investorId: string, overrides: Record<string, unknown> = {}) =>
  createValidatedAccount(investorId, "Aisha Rahman", { bankDetails: BANK, addressStreet: AE_ADDRESS.street, addressCity: AE_ADDRESS.city, addressPostcode: null, addressCountry: "AE", ...overrides });

describe("Agreement requirements — what the API tells the client", () => {
  it("lists what an individual must provide: the identity document, then the bank account", async () => {
    const { user } = await createUser();
    const res = await request(app).get("/investors/me/agreement-profile").set(headers(user.id)).expect(200);

    expect(res.body.requirements.complete).toBe(false);
    const required = (res.body.requirements.required as Missing[]).map((r) => r.key);
    expect(required.slice(0, 2)).toEqual(["identity_document_type", "identity_document_number"]);
    expect(required).toEqual(expect.arrayContaining(["bankDetails_bankName", "bankDetails_country", "accountHolder_firstName", "accountHolder_lastName", "bankDetails_swiftBic", "bankDetails_accountNumber_or_iban"]));
    expect(required.filter((k: string) => k.startsWith("accountAddress_"))).toEqual([]); // the holder's address is optional
    // Nothing is filled in yet: the identity items, and the bank account as a whole.
    expect(missingKeys(res.body)).toEqual(["identity_document_type", "identity_document_number", "bank_account"]);
    for (const m of res.body.requirements.missing as Missing[]) {
      expect(m.label.length).toBeGreaterThan(3);
      expect(m.message).toMatch(/^[A-Z].*\.$/); // a sentence for the investor
      expect(m.fields.length).toBeGreaterThan(0);
    }
    const byKey = Object.fromEntries((res.body.requirements.required as Missing[]).map((r) => [r.key, r]));
    expect(byKey.bankDetails_swiftBic.fields).toEqual(["bankDetails.swiftBic"]);
    expect(byKey.accountHolder_firstName.fields).toEqual(["accountHolder.firstName"]);
    // Until a country is chosen, an account number OR an IBAN is accepted: one requirement, satisfied by either field.
    expect(byKey.bankDetails_accountNumber_or_iban.fields).toEqual(["bankDetails.accountNumber", "bankDetails.iban"]);
    // Next of kin and tax ID are never required.
    expect(JSON.stringify(res.body.requirements)).not.toMatch(/nextOfKin|taxId/);
  });

  it("does not ask a company for an identity document or a first and last name — its registration number and name come from its verified business record", async () => {
    const { user } = await createApprovedBusinessInvestor();
    const res = await request(app).get("/investors/me/agreement-profile").set(headers(user.id)).expect(200);
    const required = (res.body.requirements.required as Missing[]).map((r) => r.key);
    expect(required).not.toContain("identity_document_type");
    expect(required).not.toContain("accountHolder_firstName");
    expect(required).toContain("bankDetails_bankName");
  });

  it("becomes complete once the identity and a complete account are there — with next of kin left entirely empty", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await accountFor(investorProfile.id);
    const res = await patchProfile(user.id, IDENTITY).expect(200);
    expect(res.body.agreementProfile.nextOfKin).toBeNull();
    expect(res.body.requirements).toMatchObject({ complete: true, missing: [] });
  });

  it("asks the account for an account number or an IBAN, either one, whatever the country (and no address)", async () => {
    const a = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await accountFor(a.investorProfile.id, { bankDetails: { ...BANK, iban: undefined, accountNumber: "000123456789" } });
    const accountNumberOnly = await patchProfile(a.user.id, IDENTITY).expect(200);
    expect(accountNumberOnly.body.requirements).toMatchObject({ complete: true, missing: [] }); // the UAE no longer insists on an IBAN
    const neither = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await accountFor(neither.investorProfile.id, { bankDetails: { ...BANK, iban: undefined } });
    const noNumbers = await patchProfile(neither.user.id, IDENTITY).expect(200);
    expect(missingKeys(noNumbers.body)).toEqual(["bankDetails_accountNumber_or_iban"]);

    const b = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await createValidatedAccount(b.investorProfile.id, "Aisha Rahman", {
      bankDetails: KE_BANK_DETAILS,
      addressStreet: KE_ADDRESS.street,
      addressCity: KE_ADDRESS.city,
      addressPostcode: KE_ADDRESS.postcode,
      addressCountry: "KE",
    });
    const ke = await patchProfile(b.user.id, IDENTITY).expect(200);
    expect(ke.body.requirements.complete).toBe(true);
    expect(ke.body.requirements.required.map((r: Missing) => r.key)).not.toContain("bankDetails_iban");
    expect(ke.body.requirements.required.map((r: Missing) => r.key)).toContain("bankDetails_accountNumber_or_iban");
  });

  it("names each missing item as an account saved under the old rules is inspected", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    // The kind of record that exists from before: a bank name and country, nothing else.
    await prisma.investingAccount.create({ data: { investorId: investorProfile.id, type: "individual", legalName: "Aisha Rahman", bankDetails: { bankName: "Emirates NBD", country: "AE" } } });
    const res = await patchProfile(user.id, IDENTITY).expect(200);
    expect(missingKeys(res.body).sort()).toEqual(
      ["accountHolder_firstName", "accountHolder_lastName", "bankDetails_accountNumber_or_iban", "bankDetails_swiftBic"].sort(),
    );
    expect(res.body.requirements.complete).toBe(false);
  });
});

describe("Agreement requirements — saving", () => {
  it("never blocks saving the identity details, however little is given", async () => {
    const { user } = await createUser();
    await patchProfile(user.id, { identityDocumentType: "passport" }).expect(200);
    await patchProfile(user.id, { identityDocumentNumber: "P1234567" }).expect(200);
    await patchProfile(user.id, {}).expect(200);
  });

  it("refuses an incomplete bank block with a plain message per field (nothing is saved, no code is sent)", async () => {
    const { user } = await createUser();
    const res = await patchProfile(user.id, { bankDetails: { bankName: "Emirates NBD" } });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("BANK_DETAILS_INVALID");
    expect(res.body.error.details.issues.map((i: { field: string }) => i.field)).toContain("bankDetails.country");
    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
  });

  it("still refuses an unreal country; a SWIFT/BIC of any shape is accepted (no format is checked)", async () => {
    const { user } = await createUser();
    const uk = await patchProfile(user.id, { bankDetails: { ...BANK, country: "UK" } });
    expect(uk.status).toBe(422);
    expect(JSON.stringify(uk.body)).toMatch(/ISO country code/);
    expect((await patchProfile(user.id, { bankDetails: { ...BANK, country: "ZZ" } })).status).toBe(422);
    expect(await prisma.investingAccount.count()).toBe(0);
    const odd = await patchProfile(user.id, { ...COMPLETE_CHANGE, bankDetails: { ...BANK, swiftBic: "ABC" } });
    expect(odd.status).toBe(200);
    expect(odd.body.bankAccountChange.status).toBe("applied");
  });

  it("tidies what is saved: a lowercase country, a spaced SWIFT/BIC and a spaced IBAN are stored in their standard form", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    const res = await patchProfile(user.id, { ...COMPLETE_CHANGE, bankDetails: { ...BANK, country: "ae", swiftBic: "ebil aead", iban: "ae07 0331 2345 6789 0123 456" } }).expect(200);
    expect(res.body.bankAccountChange.status).toBe("applied"); // a first entry: saved at once
    const stored = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: investorProfile.id } });
    expect(stored.bankDetails).toEqual(BANK);
  });
});

describe("Currency — never asked for, always USD", () => {
  it("refuses any currency on the bank details — a wrong one, and even the right one — with a plain message", async () => {
    const { user } = await createUser();
    for (const currency of ["EWE", "AED", "USD", "usd"]) {
      const res = await patchProfile(user.id, { bankDetails: { ...BANK, currency } });
      expect(res.status, currency).toBe(422);
      expect(JSON.stringify(res.body), currency).toMatch(/all investments and payouts are in US dollars/);
    }
    expect(await prisma.investingAccount.count()).toBe(0);
  });

  it("reads as USD", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await accountFor(investorProfile.id);
    const res = await patchProfile(user.id, IDENTITY).expect(200);
    expect(res.body.agreementProfile.investingAccount.currency).toBe("USD");
    expect(res.body.agreementProfile.investingAccount.bankDetails).not.toHaveProperty("currency");
  });

  it("never shows or carries forward a nonsense value saved before the field was removed", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    const account = await accountFor(investorProfile.id, { bankDetails: { ...BANK, currency: "EWE" } });

    const read = await request(app).get("/investors/me/agreement-profile").set(headers(user.id)).expect(200);
    expect(read.body.agreementProfile.investingAccount.currency).toBe("USD");
    expect(JSON.stringify(read.body)).not.toContain("EWE");

    // Any confirmed write to the account drops it from the stored record.
    const submitted = await patchProfile(user.id, { bankDetails: { ...BANK, bankName: "Emirates NBD PJSC" } }).expect(200);
    await request(app)
      .post(`/investors/me/bank-account/changes/${submitted.body.bankAccountChange.change.id}/confirm`)
      .set(headers(user.id))
      .send({ code: lastConfirmationCode(user.email) })
      .expect(200);
    const stored = await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(stored.bankDetails).toEqual({ ...BANK, bankName: "Emirates NBD PJSC" });
  });
});

// ---------------------------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------------------------

async function draftWithEnvelope(userId: string) {
  const pkg = await createPublishedPackageWithAllocations();
  const commit = await request(app)
    .post("/investments")
    .set(headers(userId))
    .send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true })
    .expect(201);
  const investmentId = commit.body.investment.id as string;
  const { fields } = await createSignableTemplate();
  const start = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(headers(userId)).expect(200);
  return { investmentId, envelopeId: start.body.envelope.id as string, start, fields };
}

const signBody = (fields: Awaited<ReturnType<typeof createSignableTemplate>>["fields"]) => ({
  witnessPresent: false,
  values: [
    { fieldId: fields.confirm.id, value: "true" },
    { fieldId: fields.choice.id, value: "email" },
    { fieldId: fields.investorSignature.id, signature: { method: "typed", text: "Aisha Rahman" } },
  ],
});

// Each case: everything provided EXCEPT the named piece, which the message must then name.
// `account: null` = no account at all; otherwise the overrides to a complete UAE account.
const SIGNING_CASES: { name: string; identity: object; account: Record<string, unknown> | null; label: string; key: string }[] = [
  { name: "identity document type", identity: { identityDocumentNumber: "P1234567" }, account: {}, label: "Identity document type", key: "identity_document_type" },
  { name: "identity document number", identity: { identityDocumentType: "passport" }, account: {}, label: "Identity document number", key: "identity_document_number" },
  { name: "bank name", identity: IDENTITY, account: { bankDetails: { ...BANK, bankName: undefined } }, label: "Bank name", key: "bankDetails_bankName" },
  { name: "bank country", identity: IDENTITY, account: { bankDetails: { ...BANK, country: undefined } }, label: "Bank country", key: "bankDetails_country" },
  { name: "account number or IBAN (one of the two is needed)", identity: IDENTITY, account: { bankDetails: { ...BANK, iban: undefined } }, label: "Account number or IBAN", key: "bankDetails_accountNumber_or_iban" },
  { name: "SWIFT/BIC", identity: IDENTITY, account: { bankDetails: { ...BANK, swiftBic: undefined } }, label: "SWIFT/BIC code", key: "bankDetails_swiftBic" },
  { name: "account holder's first name", identity: IDENTITY, account: { firstName: null }, label: "First name", key: "accountHolder_firstName" },
  { name: "account holder's last name", identity: IDENTITY, account: { lastName: null }, label: "Last name", key: "accountHolder_lastName" },
  { name: "bank account entirely", identity: IDENTITY, account: null, label: "Payout bank account", key: "bank_account" },
];

describe("Agreement requirements — enforced when the agreement is signed", () => {
  for (const c of SIGNING_CASES) {
    it(`refuses to sign without the ${c.name}, naming it, signs nothing — and signs once it is added`, async () => {
      const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
      await patchProfile(user.id, c.identity).expect(200);
      if (c.account) await accountFor(investorProfile.id, c.account);
      const { investmentId, envelopeId, start, fields } = await draftWithEnvelope(user.id);

      // Told before trying to sign: the envelope's own response and the document's party details.
      expect(start.body.requirements.complete).toBe(false);
      expect(missingKeys(start.body)).toContain(c.key);
      const before = await request(app).get(`/esign/envelopes/${envelopeId}/party-details`).set(headers(user.id)).expect(200);
      expect(missingKeys({ requirements: before.body.partyDetails.requirements })).toContain(c.key);

      const refused = await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields));
      expect(refused.status).toBe(422);
      expect(refused.body.error.code).toBe("AGREEMENT_DETAILS_INCOMPLETE");
      expect(refused.body.error.message).toContain(c.label);
      expect(refused.body.error.message).toContain("Nothing has been signed");
      expect(refused.body.error.details.missing.map((m: Missing) => m.key)).toContain(c.key);
      expect(refused.body.error.details.missing.every((m: Missing) => typeof m.message === "string")).toBe(true);

      // Nothing was signed, stored or frozen.
      expect((await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } })).status).toBe("pending");
      const investment = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
      expect(investment.status).toBe("draft");
      expect(investment.agreementPartySnapshot).toBeNull();
      expect(await prisma.esignFieldValue.count({ where: { envelopeId } })).toBe(0);

      // Add it on the document itself. Identity applies at once; a first bank account applies at once too;
      // a change to a bank account that exists must be confirmed with the emailed code — and signing is
      // refused (409) until it is.
      const body = c.key.startsWith("identity") ? IDENTITY : { ...IDENTITY, ...COMPLETE_CHANGE };
      const fixed = await request(app).patch(`/esign/envelopes/${envelopeId}/party-details`).set(headers(user.id)).send(body).expect(200);
      if (c.account === null) {
        expect(fixed.body.bankAccountChange.status).toBe("applied");
        expect(fixed.body.partyDetails.requirements.complete).toBe(true); // the response already shows the saved account
      } else if (fixed.body.bankAccountChange) {
        expect(fixed.body.bankAccountChange.status).toBe("pending_confirmation");
        const waiting = await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields));
        expect(waiting.status).toBe(409);
        expect(waiting.body.error.message).toMatch(/waiting for its confirmation code/);
        await request(app)
          .post(`/investors/me/bank-account/changes/${fixed.body.bankAccountChange.change.id}/confirm`)
          .set(headers(user.id))
          .send({ code: lastConfirmationCode(user.email) })
          .expect(200);
      }
      const after = await request(app).get(`/esign/envelopes/${envelopeId}/party-details`).set(headers(user.id)).expect(200);
      expect(after.body.partyDetails.requirements).toMatchObject({ complete: true, missing: [] });
      await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields)).expect(200);
    });
  }

  it("names every missing detail at once, not just the first", async () => {
    const { user } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    const { envelopeId, fields } = await draftWithEnvelope(user.id);
    const refused = await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields));
    expect(refused.status).toBe(422);
    for (const label of ["Identity document type", "Identity document number", "Payout bank account"]) {
      expect(refused.body.error.message).toContain(label);
    }
  });

  it("names every missing bank detail at once for an account saved under the old rules", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await patchProfile(user.id, IDENTITY).expect(200);
    await prisma.investingAccount.create({ data: { investorId: investorProfile.id, type: "individual", legalName: "Aisha Rahman", bankDetails: { bankName: "Emirates NBD", country: "AE" } } });
    const { envelopeId, fields } = await draftWithEnvelope(user.id);
    const refused = await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields));
    expect(refused.status).toBe(422);
    for (const label of ["First name", "Last name", "Account number or IBAN", "SWIFT/BIC code"]) {
      expect(refused.body.error.message).toContain(label);
    }
    expect(refused.body.error.message).not.toMatch(/Street address|City/); // the holder's address is optional
  });

  it("a bank-details change the investor cancels no longer holds up signing — the details already on file are signed", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await patchProfile(user.id, IDENTITY).expect(200);
    await accountFor(investorProfile.id);
    const { envelopeId, fields } = await draftWithEnvelope(user.id);

    const changed = await request(app).patch(`/esign/envelopes/${envelopeId}/party-details`).set(headers(user.id)).send({ bankDetails: { ...BANK, bankName: "Another Bank" } }).expect(200);
    const changeId = changed.body.bankAccountChange.change.id as string;
    const waiting = await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields));
    expect(waiting.status).toBe(409);
    expect(waiting.body.error.message).toMatch(/waiting for its confirmation code/);

    await request(app).post(`/investors/me/bank-account/changes/${changeId}/cancel`).set(headers(user.id)).expect(200);
    const signed = await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields));
    expect(signed.status).toBe(200);
    const investment = await prisma.investment.findFirstOrThrow({ where: { esignEnvelopes: { some: { id: envelopeId } } } });
    expect((investment.agreementPartySnapshot as { bankDetails: { details: { bankName: string } } }).bankDetails.details.bankName).toBe(BANK.bankName); // not the cancelled change
  });

  it("signs with a malformed IBAN on file: the company holds it to no format rule, and Airwallex's answer is only recorded — the document prints what is on file", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await patchProfile(user.id, IDENTITY).expect(200);
    await accountFor(investorProfile.id, { bankDetails: { ...BANK, iban: "AE000331234567890123456" }, validationStatus: "refused", validatedAt: null, validationMessage: "The IBAN is not valid." });
    const { investmentId, envelopeId, start, fields } = await draftWithEnvelope(user.id);
    expect(start.body.requirements.complete).toBe(true);
    await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields)).expect(200);
    const snapshot = (await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } })).agreementPartySnapshot as { bankDetails: { details: { iban: string } } };
    expect(snapshot.bankDetails.details.iban).toBe("AE000331234567890123456");
  });

  it("is not blocked by next of kin being empty", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await patchProfile(user.id, IDENTITY).expect(200);
    await accountFor(investorProfile.id);
    const { envelopeId, fields } = await draftWithEnvelope(user.id);
    const res = await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields));
    expect(res.status).toBe(200);
    const investment = await prisma.investment.findFirstOrThrow({ where: { esignEnvelopes: { some: { id: envelopeId } } } });
    expect((investment.agreementPartySnapshot as { nextOfKin: unknown }).nextOfKin).toBeNull();
  });

  it("does not let a company be refused for an identity document or a personal name it has no way to give", async () => {
    const { user, investorProfile } = await createApprovedBusinessInvestor();
    await createValidatedAccount(investorProfile.id, "Acme Holdings Ltd", {
      type: "company",
      firstName: null,
      lastName: null,
      bankDetails: BANK,
      addressStreet: AE_ADDRESS.street,
      addressCity: AE_ADDRESS.city,
      addressPostcode: null,
      addressCountry: "AE",
    });
    const { envelopeId, fields, start } = await draftWithEnvelope(user.id);
    expect(start.body.requirements.complete).toBe(true);
    await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields)).expect(200);
  });

  it("freezes the bank details at signing without any currency, even where a stale one is stored; the snapshot also holds the holder's names and address", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await patchProfile(user.id, IDENTITY).expect(200);
    await accountFor(investorProfile.id, { bankDetails: { ...BANK, currency: "EWE" } });

    const { investmentId, envelopeId, fields } = await draftWithEnvelope(user.id);
    await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields)).expect(200);
    const snapshot = (await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } })).agreementPartySnapshot as {
      bankDetails: { details: Record<string, unknown>; firstName: string; address: { city: string } };
    };
    expect(snapshot.bankDetails.details).toEqual(BANK);
    expect(snapshot.bankDetails).toMatchObject({ firstName: "Aisha", address: { city: "Dubai" } });
  });

  it("does not show a nonsense currency from an older signed snapshot, and leaves the signed record as it was", async () => {
    const { user, investorProfile } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    await patchProfile(user.id, IDENTITY).expect(200);
    await accountFor(investorProfile.id);
    const { investmentId, envelopeId, fields } = await draftWithEnvelope(user.id);
    await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headers(user.id)).send(signBody(fields)).expect(200);

    // An agreement signed while the form still asked for a currency.
    const signed = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
    const old = signed.agreementPartySnapshot as { bankDetails: { legalName: string; details: object } };
    const withStale = { ...old, bankDetails: { ...old.bankDetails, details: { ...old.bankDetails.details, currency: "EWE" } } };
    await prisma.investment.update({ where: { id: investmentId }, data: { agreementPartySnapshot: withStale } });

    const read = await request(app).get(`/investments/${investmentId}`).set(headers(user.id)).expect(200);
    // The IBAN is shown masked (no response carries a whole one); every other detail is as signed.
    expect(read.body.investment.agreementPartySnapshot.bankDetails.details).toEqual({ ...BANK, iban: "••••3456" });
    expect(JSON.stringify(read.body)).not.toContain("EWE");
    const stored = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
    expect(stored.agreementPartySnapshot).toEqual(withStale); // the record itself is untouched
  });
});
